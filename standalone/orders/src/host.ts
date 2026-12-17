import { createDecipheriv, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPublicClient, http, keccak256 } from 'viem'
import { cloudConfig } from '../cloudflare/config.ts'
import { FIXED } from './config.ts'
import { ViemOrderChain } from './chain.ts'
import { ORDER_IO_TIMEOUT_MS } from './http.ts'
import { OrdersKeeper } from './keeper.ts'
import { OrderLoop } from './loop.ts'
import { OrdersService } from './service.ts'
import { createOrdersServer } from './server.ts'
import { OrderStore } from './store.ts'

import { keeper, settlement, gasBudget } from './target.ts'
import { verifyHandoff } from './import-state.ts'
const read = (name: string) => readFileSync(join(process.env.CREDENTIALS_DIRECTORY!, name), 'utf8').trim()

// Accept only the reviewed V3 keystore format. Authentication precedes decryption and address verification.
function loadKey(): string {
  const file = JSON.parse(read('keeper.json'))
  const c = file.crypto ?? file.Crypto, params = c.kdfparams
  if (file.version !== 3 || c.kdf !== 'scrypt' || c.cipher !== 'aes-128-ctr' || params.dklen !== 32 ||
      params.n !== 8192 || params.r !== 8 || params.p !== 1 || !/^[a-f0-9]{64}$/i.test(c.ciphertext)) throw Error('Unexpected keystore')
  const key = scryptSync(read('password'), Buffer.from(params.salt, 'hex'), 32, { N: params.n, r: params.r, p: params.p })
  try {
    const bytes = Buffer.from(c.ciphertext, 'hex')
    const digest = keccak256(Buffer.concat([key.subarray(16), bytes]), 'bytes')
    if (!timingSafeEqual(digest, Buffer.from(c.mac, 'hex'))) throw Error('Invalid keystore')
    const cipher = createDecipheriv('aes-128-ctr', key.subarray(0, 16), Buffer.from(c.cipherparams.iv, 'hex'))
    const plain = Buffer.concat([cipher.update(bytes), cipher.final()])
    try { return '0x' + plain.toString('hex') } finally { plain.fill(0) }
  } finally { key.fill(0) }
}

function orderChain(config: ConstructorParameters<typeof ViemOrderChain>[0]) {
  let count = 0
  return new ViemOrderChain(config, createPublicClient({ cacheTime: 0, transport: http(FIXED.rpcUrl, {
    retryCount: 0, timeout: ORDER_IO_TIMEOUT_MS, fetchOptions: { redirect: 'manual' },
    fetchFn: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url !== FIXED.rpcUrl || ++count > 45) throw Error('Order RPC unavailable')
      return fetch(input, init)
    },
  }) }))
}

async function main() {
  process.umask(0o077)
  const check = process.argv[2] === '--check'
  if (!check && read('active') !== 'soda-orders-196-single-writer') throw Error('Inactive')
  const { config, pollMs, signer } = cloudConfig({
    ORDERS_KEEPER_ADDRESS: keeper, ORDERS_KEEPER_PRIVATE_KEY: loadKey(), ORDERS_EXECUTION_ENABLED: 'true',
    ORDERS_POLL_MS: '10000', ORDERS_GAS_BUDGET_WEI: gasBudget,
    ORDERS_PUBLIC_ORIGIN: 'https://swap.ignix.bot', ORDERS_ADDITIONAL_PUBLIC_ORIGINS: '["https://soda.ignix.bot"]',
  })
  if (!signer || !config.executionEnabled || !pollMs || config.settlement !== settlement) throw Error('Unexpected deployment')
  if (!await orderChain(config).ready()) throw Error('Chain verification failed')
  if (check) { console.log('Order keeper address, deployment and chain bindings verified'); return }
  const path = join(process.env.STATE_DIRECTORY!, 'orders.sqlite')
  if (!existsSync(path)) throw Error('Migrated database required')
  verifyHandoff(path, keeper)
  const store = new OrderStore(path)
  const loop = new OrderLoop(pollMs, () => store.hasWork(), async () => {
    const instance = new OrdersKeeper(config, store, orderChain(config), signer)
    await instance.runOnce({ maxOrders: 1, maxRecoveries: 1, stopAfterRecovery: true })
  })
  const server = createOrdersServer(() => new OrdersService(config, store, orderChain(config), undefined, { maxListRefresh: 6 }), loop.run)
  server.listen(8792, '127.0.0.1', () => loop.schedule())
  const stop = () => { const drained = loop.stop(); server.close(() => { void drained.then(() => store.close()) }) }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
void main().catch(() => { console.error('Orders startup checks failed'); process.exitCode = 1 })
