import { DatabaseSync } from 'node:sqlite'
import { closeSync, lstatSync, openSync } from 'node:fs'
import { OrderStore } from './store.ts'

const tables = ['orders', 'executions', 'execution_resolutions', 'keeper_progress', 'keeper_budget', 'read_progress']
function checkState(db: DatabaseSync, signer: string) {
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) throw Error('SQLite integrity check failed')
  for (const name of tables) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)) throw Error('Incomplete order database')
  }
  const costs = db.prepare('SELECT signer,actual_cost,max_cost FROM executions').all()
  let total = 0n
  for (const row of costs) {
    const value = String(row.actual_cost ?? row.max_cost)
    if (String(row.signer).toLowerCase() !== signer.toLowerCase() || !/^\d+$/.test(value)) throw Error('Unexpected signer or cost')
    total += BigInt(value)
  }
  if (db.prepare('SELECT total FROM keeper_budget WHERE id=1').get()?.total !== String(total) ||
      db.prepare('SELECT 1 FROM executions e LEFT JOIN orders o ON e.order_id=o.id WHERE o.id IS NULL LIMIT 1').get() ||
      !db.prepare('SELECT 1 FROM orders LIMIT 1').get()) throw Error('Invalid order journal')
  return total
}

// Validate before opening OrderStore, whose normal initialization creates missing tables.
export function verifyHandoff(path: string, signer: string) {
  const file = lstatSync(path)
  if (!file.isFile() || (file.mode & 0o077)) throw Error('Private regular file required')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (db.prepare('SELECT signer FROM handoff WHERE id=1').get()?.signer !== signer.toLowerCase()) throw Error('Handoff incomplete')
    checkState(db, signer)
  } finally { db.close() }
}

// Input is the WAL-recovered private copy. Never open the live writer or reuse an output file.
export function importState(source: string, destination: string, signer: string, budget: bigint) {
  const file = lstatSync(source)
  if (!file.isFile() || (file.mode & 0o077)) throw Error('Private regular file required')
  closeSync(openSync(destination, 'wx', 0o600))
  const store = new OrderStore(destination), db = store.database
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    db.prepare('ATTACH DATABASE ? AS old').run(source)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM main.keeper_budget')
      for (const name of tables) {
        const columns = db.prepare(`PRAGMA main.table_info(${name})`).all().map(c => c.name)
        const from = db.prepare(`PRAGMA old.table_info(${name})`).all().map(c => c.name)
        if (JSON.stringify(columns) !== JSON.stringify(from)) throw Error('Unexpected order schema')
        // Order rowids are the public pagination cursor and the keeper continuation.
        if (name === 'orders') columns.unshift('rowid')
        const fields = columns.join(',')
        const before = `SELECT ${fields} FROM old.${name}`, after = `SELECT ${fields} FROM main.${name}`
        db.exec(`INSERT INTO main.${name}(${fields}) ${before}`)
        if (db.prepare(`${before} EXCEPT ${after} LIMIT 1`).get() || db.prepare(`${after} EXCEPT ${before} LIMIT 1`).get()) throw Error('Imported order mismatch')
      }
      if (checkState(db, signer) > budget) throw Error('Review committed budget before activation')
      db.exec('CREATE TABLE handoff(id INTEGER PRIMARY KEY CHECK(id=1), signer TEXT NOT NULL)')
      db.prepare('INSERT INTO handoff VALUES(1,?)').run(signer.toLowerCase())
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    db.exec('DETACH DATABASE old; PRAGMA wal_checkpoint(TRUNCATE)')
    return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get()?.n]))
  } finally { store.close() }
}
