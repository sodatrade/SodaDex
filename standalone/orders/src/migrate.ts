import { execFileSync } from 'node:child_process'
import { openSync } from 'node:fs'
import { Client } from 'pg'
import { connection, lockWriter } from './pg-session.ts'
import { transfer } from './pg-import.ts'
import { keeper, gasBudget, settlement } from './target.ts'

async function migrate(): Promise<void> {
  const mode = process.argv[2]
  if (mode !== 'commit' && mode !== 'compare' && mode !== 'rehearse') throw Error('Invalid migration mode')
  process.umask(0o077)
  // Hold the same kernel lock as the SQLite service, including between keeper ticks.
  if (mode !== 'rehearse') {
    const fd = openSync('/srv/soda-indexer/orders/keeper.lock', 'r')
    execFileSync('/usr/bin/flock',['-n','3'],{stdio:['ignore','ignore','ignore',fd]})
  }
  const client = new Client(connection)
  client.on('error', () => { process.exit(1) })
  await client.connect()
  try {
    await lockWriter(client)
    const counts = await transfer(client,'/srv/soda-indexer/orders/orders.sqlite',keeper,BigInt(gasBudget),mode,settlement)
    console.log(mode, counts)
  } finally { await client.end() }
}

void migrate().catch(error => {
  // Driver diagnostics can contain bound values or signed execution material.
  const code = String(error?.code)
  console.error('Migration rejected', /^[A-Z0-9]{5}$/.test(code) ? code : 'validation')
  process.exitCode = 1
})
