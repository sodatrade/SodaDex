// Disposable Unix socket only. The signer and chain are generated entirely in process.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { Client } from 'pg'
import { keccak256 } from 'viem'
import { environment, executor, order, sign, settlement } from './fixture.ts'
import { OrdersKeeper } from '../src/keeper.ts'
import { OrdersService } from '../src/service.ts'
import { transfer } from '../src/pg-import.ts'
import { PostgresStore } from '../src/pg-store.ts'
import { lockWriter, verifyLedger } from '../src/pg-session.ts'

const temp = mkdtempSync('/tmp/soda-orders-test-')
const args = {host:temp,port:5432,database:'postgres',user:'soda-orders',ssl:false}
const run = (tool,...params) => execFileSync(tool,params,{stdio:['ignore','ignore','inherit'],env:{
  PATH:process.env.PATH,LANG:'C',PGHOST:temp,PGPORT:'5432',PGUSER:'postgres',PGDATABASE:'postgres',
}})
const db = new Client(args)
const inspect = new Client({...args,user:'postgres'})
const env = environment(true)
let started = false, other
try {
  run('initdb','-U','postgres','--encoding=UTF8','--no-locale','--auth-local=trust','--auth-host=reject','-D',temp+'/data')
  run('pg_ctl','-D',temp+'/data','-o',"-c listen_addresses='' -k "+temp,'-l',temp+'/pg.log','-w','start')
  started = true
  run('psql','-X','-v','ON_ERROR_STOP=1','-c','CREATE ROLE "soda-orders" LOGIN','-f','postgres.sql')
  await db.connect()
  await inspect.connect()
  await lockWriter(db)
  await assert.rejects(lockWriter(inspect), /Writer unavailable/)
  const ledger = new PostgresStore(db)
  const old = new OrdersService(env.config,env.store,env.chain)
  const value = order('90071992547409931234'), sig = await sign(value)
  const one = await old.accept({order:value,signature:sig})
  const source = env.store.database
  source.exec(`UPDATE orders SET rowid=17; INSERT INTO keeper_progress VALUES(1,17);
    CREATE TABLE handoff(id INTEGER PRIMARY KEY,signer TEXT NOT NULL)`)
  source.prepare('INSERT INTO handoff VALUES(1,?)').run(executor.address.toLowerCase())
  const copy = mode => transfer(db,env.path,executor.address,env.config.gasBudgetWei,mode,settlement)
  await assert.rejects(verifyLedger(db,executor.address))
  await assert.rejects(transfer(db,env.path,'0x0',1000000n,'commit',settlement))
  assert.equal((await copy('rehearse')).orders,1)
  assert.equal(await ledger.get(one.order.id),null)
  source.exec("UPDATE orders SET status='pending'")
  await assert.rejects(copy('commit'),/Unresolved/)
  source.exec("UPDATE orders SET status='open'")
  await copy('commit')
  await copy('compare')
  await assert.rejects(copy('commit'),/Nonempty/)
  assert.equal((await ledger.privateOrder(one.order.id)).signature,sig)
  assert.equal((await db.query('SELECT sequence FROM orders')).rows[0].sequence,'17')
  const service = new OrdersService(env.config,ledger,env.chain)
  const second = order('2'), request = { order:second, signature:await sign(second) }
  const responses = await Promise.all([service.accept(request),service.accept(request)])
  assert.equal(responses.filter(x=>x.created).length,1)
  const changed = {...second,amountIn:'22'}
  await assert.rejects(service.accept({order:changed,signature:await sign(changed)}),/Maker nonce/)
  const page = await service.list(value.maker,1)
  assert.equal(page.nextCursor,'18')
  assert.equal((await ledger.list(value.maker,1,'9999999999999999999')).nextCursor,'18')
  assert.equal((await ledger.list(value.maker,1,page.nextCursor)).orders[0].id,one.order.id)
  assert.equal((await service.list(value.maker,10)).orders.length,2)
  const ids = [one.order.id,page.orders[0].id]
  assert.deepEqual(await ledger.refreshIds(value.maker,ids,1),ids.slice(0,1))
  assert.deepEqual(await ledger.refreshIds(value.maker,ids,1),ids.slice(1))
  assert.equal((await ledger.nextEligible(1))[0].id,ids[1])
  assert.equal((await ledger.nextEligible(1))[0].id,ids[0])
  await assert.rejects(ledger.prepare(ids[0],keccak256('0x12'),'0x12',executor.address,0,200n,99n,1),/exhausted/)
  assert.equal(await ledger.gasCommitted(),0n)
  const planCount = {value:0}
  const signer = { address:executor.address, async signTransaction(plan) {
    planCount.value++
    return executor.signTransaction(plan)
  }}
  const broadcast = env.chain.broadcast.bind(env.chain)
  let observedCommit = false
  env.chain.broadcast = async raw => {
    const { rows } = await inspect.query(`SELECT raw_tx,total FROM journal.executions e
      JOIN journal.orders o ON o.id=e.order_id CROSS JOIN journal.keeper_budget
      WHERE e.status='prepared' AND o.status='pending'`)
    observedCommit = rows.length===1 && rows[0].raw_tx===raw && rows[0].total==='200000'
    return broadcast(raw)
  }
  env.chain.failBroadcast = true
  const once = async store => new OrdersKeeper(env.config,store,env.chain,signer)
    .runOnce({maxOrders:1,maxRecoveries:1,stopAfterRecovery:true})
  await once(ledger)
  assert.ok(observedCommit)
  const attempt = (await ledger.executions())[0]
  assert.equal(attempt.orderId,ids[1])
  // Simulate an abrupt session loss, including advisory lock release. No transparent reconnect.
  let disconnected = false
  db.on('error', () => { disconnected = true })
  const ended = new Promise(resolve => db.once('end',resolve))
  await inspect.query('SELECT pg_terminate_backend($1)', [db.processID])
  await ended
  assert.ok(disconnected)
  await assert.rejects(ledger.durable())
  other = new Client(args)
  await other.connect()
  await lockWriter(other)
  await verifyLedger(other,executor.address)
  const reopened = new PostgresStore(other)
  env.chain.failBroadcast = false
  await once(reopened)
  assert.equal(planCount.value,1)
  assert.equal(env.chain.broadcasts.length,2)
  assert.ok(env.chain.broadcasts.every(raw=>raw===attempt.rawTransaction))
  env.chain.completedReceipt = { hash:attempt.hash,succeeded:true,filled:true,gasCostWei:100000n,observation:(await env.chain.observe()).observation }
  env.chain.status = 2
  await once(reopened)
  assert.equal((await reopened.get(attempt.orderId)).status,'filled')
  assert.equal(await reopened.gasCommitted(),100000n)
  env.chain.previousCanonical = false
  env.chain.status = 0
  await new OrdersService(env.config,reopened,env.chain).get(attempt.orderId)
  assert.equal((await reopened.executions())[0].hash,attempt.hash)
  assert.equal(await reopened.gasCommitted(),200000n)
  const evidence = { nonce:1, observation:(await env.chain.observe()).observation }
  await reopened.resolveConsumedNonce(attempt,evidence)
  assert.equal(await reopened.hasAnyExecution(),false)
  await reopened.restoreExecution(attempt,{...evidence,nonce:0})
  assert.equal(await reopened.hasAnyExecution(),true)
  await verifyLedger(other,executor.address)
  await assert.rejects(other.query('DELETE FROM orders'),{code:'42501'})
  // This dump contains only the generated fixture and dies with the test cluster.
  run('pg_dump','-Fc','-n','journal','-f',temp+'/synthetic.dump')
  run('createdb','restored')
  run('pg_restore','--exit-on-error','-d','restored',temp+'/synthetic.dump')
  const restored = new Client({...args, database:'restored'})
  await restored.connect()
  try {
    await lockWriter(restored)
    await verifyLedger(restored,executor.address)
    const restoredStore = new PostgresStore(restored)
    assert.equal((await restoredStore.executions())[0].rawTransaction,attempt.rawTransaction)
    assert.equal(await restoredStore.gasCommitted(),200000n)
    assert.equal((await restoredStore.list(value.maker,1)).nextCursor,'18')
  } finally { await restored.end() }
  console.log('Postgres migration, readback, locking, pagination, atomic budget, disconnect, reorg and synthetic restore passed')
} finally {
  await Promise.allSettled([db.end(),inspect.end(),other?.end()])
  env.cleanup()
  if (started) run('pg_ctl','-D',temp+'/data','-m','fast','-w','stop')
  rmSync(temp,{recursive:true,force:true})
}
