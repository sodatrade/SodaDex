import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { importState, verifyHandoff } from '../src/import-state.ts'
import { environment, executor } from './fixture.ts'

it('preserves order rowid gaps, raw execution, cost and continuations without overwriting an existing destination', () => {
  const env = environment(), path = join(env.folder, 'copy.sqlite')
  try {
    const db = env.store.database
    db.exec(`INSERT INTO orders(rowid,id,maker,nonce,order_json,signature,status,created_at,updated_at)
      VALUES(17,'o','m','1','{}','fixture','pending',1,1);
      INSERT INTO keeper_progress VALUES(1,17);
      INSERT INTO read_progress VALUES('m',12);
      UPDATE keeper_budget SET total='23'`)
    db.prepare("INSERT INTO executions(order_id,hash,raw_tx,signer,nonce,max_cost,status) VALUES('o','h','fixture',?,8,'23','prepared')").run(executor.address)
    expect(() => verifyHandoff(env.path, executor.address)).toThrow()
    expect(() => importState(env.path, path + '.bad', executor.address, 22n)).toThrow()
    expect(() => verifyHandoff(path + '.bad', executor.address)).toThrow()
    expect(importState(env.path, path, executor.address, 23n)).toMatchObject({ orders: 1, executions: 1 })
    verifyHandoff(path, executor.address)
    expect(() => importState(env.path, path, executor.address, 23n)).toThrow()
    const copy = new DatabaseSync(path)
    try {
      expect(copy.prepare('SELECT rowid FROM orders').get()?.rowid).toBe(17)
      expect(copy.prepare('SELECT nonce,raw_tx FROM executions').get()).toMatchObject({ nonce: 8, raw_tx: 'fixture' })
      expect(copy.prepare('SELECT sequence FROM keeper_progress').get()?.sequence).toBe(17)
      copy.exec('DROP TABLE read_progress')
      expect(() => verifyHandoff(path, executor.address)).toThrow()
    } finally { copy.close() }
  } finally { env.cleanup() }
})
