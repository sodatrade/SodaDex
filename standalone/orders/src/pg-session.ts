import { Client } from 'pg'
import { keeper } from './target.ts'

export const connection = {
  host: '/run/postgresql-soda-indexer', port: 5433, database: 'soda_orders',
  user: 'soda-orders', ssl: false, connectionTimeoutMillis: 5000,
}

// One session owns both the writer lock and every commit. Never reconnect under a running signer.
export async function lockWriter(db: Client): Promise<void> {
  await db.query("SET search_path = pg_catalog, journal; SET synchronous_commit = on; SET statement_timeout = '15s'")
  const r = await db.query("SELECT current_setting('fsync') AS fsync, current_setting('full_page_writes') AS full, pg_try_advisory_lock(196,1397703745) AS held")
  if (!r.rows[0].held || r.rows[0].fsync !== 'on' || r.rows[0].full !== 'on') throw Error('Writer unavailable')
}

export async function verifyLedger(db: Client, signer: string): Promise<void> {
  const result = await db.query(`
    SELECT (SELECT signer FROM handoff WHERE id=1)=$1
      AND EXISTS (SELECT 1 FROM orders)
      AND NOT EXISTS (SELECT 1 FROM executions WHERE lower(signer)<>$1 OR actual_cost::numeric > max_cost::numeric)
      AND (SELECT total FROM keeper_budget WHERE id=1) =
          (SELECT coalesce(sum(coalesce(actual_cost,max_cost)::numeric),0)::text FROM executions)
      AS valid`, [signer.toLowerCase()])
  if (result.rows[0]?.valid !== true) throw Error('Invalid order ledger')
}

export async function openJournal(): Promise<Client> {
  const db = new Client(connection)
  db.on('error', () => { console.error('Order writer connection lost'); process.exit(1) })
  try {
    await db.connect()
    await lockWriter(db)
    await verifyLedger(db, keeper)
    return db
  } catch (error) { await db.end(); throw error }
}
