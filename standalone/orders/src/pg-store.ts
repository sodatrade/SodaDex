import type { Client } from 'pg'
import { keccak256, type Address, type Hex } from 'viem'
import type { SodaLimitOrder } from '../../order-types.ts'
import type { KeeperNonceObservation } from './chain-types.ts'
import type { ChainObservation, PublicOrder } from './types.ts'
import { ActorKeeperGuard } from './sql.ts'
import {
  execution, view, terminal, GasBudgetExceeded, NonceConflict,
  type OrderBackend, type OrderUpdate, type OrderRow, type StoredExecution, type StoredOrder,
} from './repository.ts'

export class PostgresStore extends ActorKeeperGuard implements OrderBackend {
  readonly #db: Client
  #tail = Promise.resolve()
  constructor(db: Client) { super(); this.#db = db }

  // List refresh runs concurrent reads. Queue complete DB operations, including their commits.
  private serial<T>(work: (db: Client) => Promise<T>): Promise<T> {
    const op = this.#tail.then(() => work(this.#db))
    this.#tail = op.then(() => {}, () => {})
    return op
  }
  private transaction<T>(work: (db: Client) => Promise<T>): Promise<T> {
    return this.serial(async db => {
      await db.query('BEGIN')
      try {
        const result = await work(db)
        const end = await db.query('COMMIT')
        if (end.command !== 'COMMIT') throw Error('Journal commit failed')
        return result
      } catch (err) { await db.query('ROLLBACK'); throw err }
    })
  }
  async close(): Promise<void> { await this.#tail; await this.#db.end() }
  async durable(): Promise<void> {
    await this.serial(async db => { await db.query('SELECT 1') })
  }
  privateOrder(id: string): Promise<StoredOrder | null> {
    return this.serial(async db => {
      const row = (await db.query<OrderRow>('SELECT * FROM orders WHERE id=$1', [id])).rows[0]
      return row ? { public: view(row), signature: row.signature } : null
    })
  }
  async get(id: string): Promise<PublicOrder | null> { return (await this.privateOrder(id))?.public ?? null }
  insert(id: Hex, order: SodaLimitOrder, signature: Hex, observation: ChainObservation, now: number) {
    return this.transaction(async db => {
      const maker = order.maker.toLowerCase(), json = JSON.stringify(order)
      // The session lock and operation queue serialize allocation. Gaps in imported rowids remain valid cursors.
      const added = await db.query<OrderRow>(`INSERT INTO orders
        (sequence,id,maker,nonce,order_json,signature,status,created_at,updated_at,observation_json)
        VALUES ((SELECT coalesce(max(sequence),0)+1 FROM orders),$1,$2,$3,$4,$5,'open',$6,$6,$7)
        ON CONFLICT (maker,nonce) DO NOTHING RETURNING *`, [id,maker,order.nonce,json,signature,now,JSON.stringify(observation)])
      const row = added.rows[0] ?? (await db.query<OrderRow>('SELECT * FROM orders WHERE maker=$1 AND nonce=$2', [maker,order.nonce])).rows[0]
      if (!row || row.id !== id || row.order_json !== json) throw new NonceConflict('Maker nonce already belongs to another order')
      return { order: view(row), created: added.rowCount === 1 }
    })
  }
  list(maker: string, limit: number, cursor?: string) {
    return this.serial(async db => {
      const max = '9223372036854775807'
      const before = cursor && BigInt(cursor) < BigInt(max) ? cursor : max
      const rows = (await db.query<OrderRow & {sequence: string}>(`SELECT * FROM orders
        WHERE maker=$1 AND sequence < $2 ORDER BY sequence DESC LIMIT $3`, [maker.toLowerCase(),before,limit+1])).rows
      return { orders: rows.slice(0,limit).map(view), nextCursor: rows.length > limit ? rows[limit-1].sequence : null }
    })
  }
  async refreshIds(maker: string, ids: Hex[], limit: number): Promise<Hex[]> {
    if (ids.length <= limit) return ids
    return this.transaction(async db => {
      const key = maker.toLowerCase()
      const prior = (await db.query('SELECT position FROM read_progress WHERE maker=$1',[key])).rows[0]
      const pos = (prior?.position ?? 0) % ids.length
      await db.query(`INSERT INTO read_progress VALUES($1,$2)
        ON CONFLICT(maker) DO UPDATE SET position=excluded.position`,[key,(pos+limit)%ids.length])
      return Array.from({ length: limit }, (_,i) => ids[(pos+i)%ids.length])
    })
  }
  hasWork(): Promise<boolean> {
    return this.serial(async db => (await db.query(`SELECT EXISTS(SELECT 1 FROM orders WHERE status IN ('open','pending'))
      OR EXISTS(SELECT 1 FROM executions WHERE status IN ('prepared','broadcast')) AS pending`)).rows[0].pending)
  }
  hasAnyExecution(): Promise<boolean> {
    return this.serial(async db => !!(await db.query("SELECT 1 FROM executions WHERE status IN ('prepared','broadcast') LIMIT 1")).rowCount)
  }
  hasExecution(id: Hex, includeFinished = false): Promise<boolean> {
    return this.serial(async db => !!(await db.query(`SELECT 1 FROM executions WHERE order_id=$1
      AND ($2 OR status IN ('prepared','broadcast')) LIMIT 1`, [id,includeFinished])).rowCount)
  }
  nextEligible(limit: number): Promise<PublicOrder[]> {
    return this.transaction(async db => {
      const rows = (await db.query<OrderRow & {sequence: string}>(`SELECT * FROM orders WHERE status IN ('open','pending')
        ORDER BY sequence <= coalesce((SELECT sequence FROM keeper_progress WHERE id=1),0), sequence LIMIT $1`,[limit])).rows
      if (rows.length) await db.query(`INSERT INTO keeper_progress VALUES(1,$1)
        ON CONFLICT(id) DO UPDATE SET sequence=excluded.sequence`,[rows.at(-1)!.sequence])
      return rows.map(view)
    })
  }
  update(id: Hex, state: OrderUpdate, now: number): Promise<PublicOrder> {
    return this.transaction(async db => {
      const current = await lockedOrder(db,id)
      if (terminal(current.status) && state.status !== current.status) return current
      return writeOrder(db,current,state,now)
    })
  }
  applyChainObservation(expected: PublicOrder, state: OrderUpdate & {observation: ChainObservation}, canonical: boolean | null, now: number): Promise<PublicOrder> {
    return this.transaction(async db => {
      const current = await lockedOrder(db,expected.id)
      if (current.status !== expected.status || JSON.stringify(current.observation) !== JSON.stringify(expected.observation)) return current
      const reverted = terminal(current.status) && canonical === false
      if (reverted && current.status !== state.status) {
        const rows = await db.query("SELECT hash FROM executions WHERE order_id=$1 AND status IN ('confirmed','reverted','nonce_consumed')",[current.id])
        for (const row of rows.rows) await setCost(db,row.hash,null,'prepared')
        await db.query('DELETE FROM execution_resolutions WHERE hash IN (SELECT hash FROM executions WHERE order_id=$1)',[current.id])
      }
      if (reverted && state.txHash === undefined && !(await db.query("SELECT 1 FROM executions WHERE order_id=$1 AND status IN ('prepared','broadcast') LIMIT 1",[current.id])).rowCount)
        return writeOrder(db,current,{...state,txHash:null},now)
      return writeOrder(db,current,state,now)
    })
  }
  executions(limit = 16): Promise<StoredExecution[]> {
    return this.serial(async db => (await db.query("SELECT * FROM executions WHERE status IN ('prepared','broadcast') ORDER BY id LIMIT $1",[limit])).rows.map(execution))
  }
  executionAtNonce(signer: Address, nonce: number): Promise<StoredExecution | null> {
    return this.serial(async db => {
      const row = (await db.query('SELECT * FROM executions WHERE signer=$1 AND nonce=$2',[signer.toLowerCase(),nonce])).rows[0]
      return row ? execution(row) : null
    })
  }
  gasCommitted(): Promise<bigint> { return this.serial(async db => readBudget(db)) }
  async prepare(orderId: Hex, hash: Hex, raw: Hex, signer: Address, nonce: number, max: bigint, ceiling: bigint, now: number): Promise<StoredExecution> {
    if (keccak256(raw) !== hash) throw Error('Signed transaction hash mismatch')
    // A committed pending order, exact signed bytes and budget reservation must precede any network broadcast.
    return this.transaction(async db => {
      const current = await lockedOrder(db,orderId)
      if (current.status !== 'open') throw Error('Order no longer open')
      const total = await readBudget(db) + max
      if (total > ceiling) throw new GasBudgetExceeded('Keeper gas budget exhausted')
      const row = (await db.query(`INSERT INTO executions(id,order_id,hash,raw_tx,signer,nonce,max_cost,status)
        VALUES ((SELECT coalesce(max(id),0)+1 FROM executions),$1,$2,$3,$4,$5,$6,'prepared') RETURNING *`,
        [orderId,hash,raw,signer.toLowerCase(),nonce,String(max)])).rows[0]
      await db.query('UPDATE keeper_budget SET total=$1 WHERE id=1',[String(total)])
      await writeOrder(db,current,{status:'pending',reason:'broadcast_unknown',txHash:hash},now)
      return execution(row)
    })
  }
  broadcast(hash: Hex): Promise<void> {
    return this.serial(async db => { await db.query("UPDATE executions SET status='broadcast' WHERE hash=$1 AND status='prepared'",[hash]) })
  }
  finish(hash: Hex, succeeded: boolean, actual: bigint): Promise<void> {
    return this.transaction(async db => setCost(db,hash,actual,succeeded ? 'confirmed' : 'reverted'))
  }
  restoreExecution(attempt: StoredExecution, state: KeeperNonceObservation): Promise<void> {
    return this.transaction(async db => {
      if (state.nonce > attempt.nonce) throw Error('Keeper nonce still consumed')
      await setCost(db,attempt.hash,null,'prepared')
      await db.query('DELETE FROM execution_resolutions WHERE hash=$1',[attempt.hash])
    })
  }
  resolveConsumedNonce(attempt: StoredExecution, state: KeeperNonceObservation): Promise<void> {
    return this.transaction(async db => {
      if (state.nonce <= attempt.nonce) throw Error('Missing nonce consumption proof')
      await db.query(`INSERT INTO execution_resolutions VALUES($1,$2,$3)
        ON CONFLICT(hash) DO UPDATE SET observation_json=excluded.observation_json, confirmed_nonce=excluded.confirmed_nonce`,
        [attempt.hash,JSON.stringify(state.observation),state.nonce])
      await setCost(db,attempt.hash,null,'nonce_consumed')
    })
  }
}

async function lockedOrder(db: Client, id: Hex): Promise<PublicOrder> {
  const row = (await db.query<OrderRow>('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[id])).rows[0]
  if (!row) throw Error('Order not found')
  return view(row)
}
async function writeOrder(db: Client, current: PublicOrder, state: OrderUpdate, now: number): Promise<PublicOrder> {
  const result = await db.query<OrderRow>(`UPDATE orders SET status=$1,reason=$2,tx_hash=$3,updated_at=$4,observation_json=$5
    WHERE id=$6 RETURNING *`,[state.status,state.reason ?? null,state.txHash === undefined ? current.txHash : state.txHash,
    now,JSON.stringify(state.observation ?? current.observation),current.id])
  return view(result.rows[0])
}
async function readBudget(db: Client): Promise<bigint> {
  return BigInt((await db.query('SELECT total FROM keeper_budget WHERE id=1')).rows[0].total)
}
async function setCost(db: Client, hash: Hex, actual: bigint | null, status: StoredExecution['status']): Promise<void> {
  const row = (await db.query('SELECT * FROM executions WHERE hash=$1 FOR UPDATE',[hash])).rows[0]
  if (!row) throw Error('Execution not found')
  const prior = execution(row)
  const total = await readBudget(db) - (prior.actualCostWei ?? prior.maxCostWei) + (actual ?? prior.maxCostWei)
  await db.query('UPDATE keeper_budget SET total=$1 WHERE id=1',[String(total)])
  await db.query('UPDATE executions SET status=$1,actual_cost=$2 WHERE hash=$3',[status,actual===null ? null : String(actual),hash])
}
