import { DatabaseSync } from 'node:sqlite'
import { lstatSync } from 'node:fs'
import type { Client } from 'pg'
import { orderId } from './chain.ts'
import { execution, type OrderRow } from './repository.ts'
import { validateStoredExecution } from './signed-transaction.ts'
import { verifyLedger } from './pg-session.ts'

// Order rowids are both the public page cursor and the keeper's round-robin position.
// Keep original JSON strings, opaque signatures, signed bytes and decimal strings byte-for-byte.
const tables = {
  orders: 'sequence,id,maker,nonce,order_json,signature,status,reason,tx_hash,created_at,updated_at,observation_json',
  executions: 'id,order_id,hash,raw_tx,signer,nonce,max_cost,status,actual_cost',
  execution_resolutions: 'hash,observation_json,confirmed_nonce',
  keeper_progress: 'id,sequence',
  keeper_budget: 'id,total',
  read_progress: 'maker,position',
  handoff: 'id,signer',
}
export type Mode = 'rehearse' | 'commit' | 'compare'
export async function transfer(db: Client, path: string, signer: string, budget: bigint, mode: Mode, settlement: string) {
  const file = lstatSync(path)
  if (!file.isFile() || (file.mode & 0o077)) throw Error('Private order database required')
  const old = new DatabaseSync(path,{readOnly:true})
  try {
    old.exec('PRAGMA trusted_schema=OFF; BEGIN')
    const has = (sql: string): boolean => Boolean(old.prepare(sql).get())
    if (old.prepare('PRAGMA application_id').get()?.application_id !== 0x534f4441 ||
        old.prepare('PRAGMA user_version').get()?.user_version !== 2 ||
        old.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || has('PRAGMA foreign_key_check') ||
        old.prepare('SELECT signer FROM handoff WHERE id=1').get()?.signer !== signer.toLowerCase() ||
        BigInt(String(old.prepare('SELECT total FROM keeper_budget WHERE id=1').get()?.total)) > budget)
      throw Error('Invalid source ledger')
    if (has("SELECT 1 FROM executions WHERE status IN ('prepared','broadcast')") ||
        has("SELECT 1 FROM orders WHERE status='pending'") ||
        (mode !== 'rehearse' && has('SELECT 1 FROM keeper_guard')))
      throw Error('Unresolved execution or active keeper')
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ' + (mode === 'compare' ? ' READ ONLY' : ''))
    try {
      const counts: Record<string, number> = {}
      for (const [table,columns] of Object.entries(tables)) {
        const source = table === 'orders' ? columns.replace('sequence,','rowid AS sequence,') : columns
        const fields = columns.split(',')
        const actual = old.prepare('PRAGMA table_info('+table+')').all().map(c => c.name)
        if (actual.join(',') !== (table === 'orders' ? fields.slice(1) : fields).join(',')) throw Error('Unexpected SQLite schema')
        const query = old.prepare('SELECT '+source+' FROM '+table+' ORDER BY 1')
        query.setReadBigInts(true)
        const rows = query.all()
        if (mode !== 'compare') {
          if ((await db.query('SELECT 1 FROM '+table+' LIMIT 1')).rowCount) throw Error('Nonempty destination')
          const sql = 'INSERT INTO '+table+'('+columns+') VALUES ('+fields.map((_,i) => '$'+(i+1)).join(',')+')'
          for (const row of rows) await db.query(sql,fields.map(k => row[k]))
        }
        const copy = (await db.query('SELECT '+columns+' FROM '+table+' ORDER BY 1')).rows
        if (copy.length !== rows.length || rows.some((row,i) => fields.some(k => {
          const v = row[k], w = copy[i][k]
          return typeof v === 'bigint' ? String(v) !== String(w) : v !== w
        }))) throw Error('Data mismatch')
        counts[table] = copy.length
      }
      await verifyLedger(db,signer)
      for (const row of (await db.query<OrderRow>('SELECT * FROM orders')).rows) {
        const order = JSON.parse(row.order_json)
        if (order.chainId !== 196 || order.settlement.toLowerCase() !== settlement.toLowerCase() ||
            order.maker.toLowerCase() !== row.maker || order.nonce !== row.nonce || orderId(order) !== row.id)
          throw Error('Order binding mismatch')
      }
      for (const row of (await db.query('SELECT e.*,o.order_json,o.signature FROM executions e JOIN orders o ON o.id=e.order_id')).rows) {
        const attempt = execution(row)
        await validateStoredExecution(attempt.rawTransaction,attempt.hash,attempt.signer,attempt.nonce,attempt.maxCostWei,JSON.parse(row.order_json),row.signature)
      }
      counts.open = Number((await db.query("SELECT count(*) AS n FROM orders WHERE status='open'")).rows[0].n)
      const end = await db.query(mode === 'commit' ? 'COMMIT' : 'ROLLBACK')
      if (end.command !== (mode === 'commit' ? 'COMMIT' : 'ROLLBACK')) throw Error('Unexpected journal state')
      return counts
    } catch (error) { await db.query('ROLLBACK'); throw error }
  } finally { old.close() }
}
