import { record, same } from '../contracts'
import { BadRequest, type Block } from '../dex-data'
import { IndexRestart } from './api'
import { trade } from './fragments'
import type { IndexStore } from './store'
import type { IndexConfig, IndexedEvent, IndexStatus } from './types'

const endpoint = 'https://hkz3wmsdtgca52h6gdy6tmg3pa0gqfys.lambda-url.ap-northeast-1.on.aws/v1/indexer/pools?view=fragments'
const pool = '0xa836644c2521879c82cfd10a12a63c6fdc749e83'
const stale = () => new IndexRestart('Index changed or page expired; return to the first page')
const uint = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const hash = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-f]{64}$/i.test(s)
function block(v: unknown): v is Block {
  return record(v) && uint(v.number) && hash(v.hash) && uint(v.timestamp)
}
function validEvent(v: unknown, from: number, through: Block): v is IndexedEvent {
  return record(v) && v.protocol === 'mining' && v.event === 'Swapped' && typeof v.address === 'string' && same(v.address, pool) &&
    uint(v.blockNumber) && v.blockNumber >= from && v.blockNumber <= through.number && uint(v.timestamp) && v.timestamp <= through.timestamp &&
    hash(v.blockHash) && (v.blockNumber !== through.number || same(v.blockHash, through.hash)) && hash(v.transactionHash) &&
    uint(v.logIndex) && v.id === v.blockHash.toLowerCase() + ':' + v.logIndex && record(v.args)
}
function page(values: unknown, chart: boolean, from: number, through: Block) {
  if (!Array.isArray(values) || values.length > (chart ? 500 : 10)) throw Error('Invalid fragment page')
  let previous: IndexedEvent | undefined
  return values.map(value => {
    if (!validEvent(value, from, through)) throw Error('Invalid fragment event')
    if (previous) {
      const order = (value.blockNumber - previous.blockNumber) || (value.logIndex - previous.logIndex)
      if (chart ? order <= 0 : order >= 0) throw Error('Unordered fragment events')
    }
    previous = value
    return trade(value)
  })
}

/** Keep opaque, expiring UUIDs in the existing actor. Never mix pre-cutover cursors with indexer snapshots. */
export async function indexedFragmentMarket(url: URL, store: IndexStore, config: IndexConfig) {
  if (!same(config.sources[0].address, pool) || config.fromBlock !== 73986476) throw Error('Wrong FABS deployment')
  const cursor = url.searchParams.get('cursor')
  if ([...url.searchParams.keys()].some(key => key !== 'cursor') || url.searchParams.getAll('cursor').length > 1 ||
      (cursor !== null && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(cursor))) throw new BadRequest('Invalid market query')
  const query = 'soda-indexer:' + config.version, saved = cursor ? store.cursor(cursor) : null
  if (cursor && (!saved || saved.query !== query || !saved.asOf)) throw stale()
  const target = new URL(endpoint)
  if (saved?.asOf) {
    target.searchParams.set('through', String(saved.through))
    target.searchParams.set('generation', String(saved.generation))
    target.searchParams.set('hash', saved.asOf.hash)
    target.searchParams.set('offset', String(saved.offset))
  }
  const response = await fetch(target, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(12_000) })
  if (response.status === 409) throw stale()
  if (!response.ok) throw Error('Fragment index unavailable')
  const data: unknown = await response.json()
  if (!record(data) || data.schemaVersion !== 1 || data.chainId !== 196 || data.source !== 'soda-indexer' ||
      data.view !== 'fragments' || !uint(data.generation) || !block(data.asOf) || !block(data.head) ||
      data.asOf.number < config.fromBlock || data.asOf.number > data.head.number ||
      (data.asOf.number === data.head.number && !same(data.asOf.hash, data.head.hash)) ||
      typeof data.more !== 'boolean') throw Error('Invalid fragment snapshot')
  const { generation, asOf, head, more } = data
  if (saved?.asOf && (generation !== saved.generation || asOf.number !== saved.through ||
      !same(asOf.hash, saved.asOf.hash) || asOf.timestamp !== saved.asOf.timestamp)) throw stale()
  const offset = saved?.offset ?? 0, trades = page(data.rows, false, config.fromBlock, asOf), chart = page(data.chart, true, config.fromBlock, asOf)
  if ((more && trades.length !== 10) || (saved && !trades.length) ||
      (!more && chart.length !== Math.min(500, offset + trades.length)) ||
      (more && chart.length < Math.min(500, offset + 11)) ||
      trades.some((row, i) => offset + i < 500 && row.id !== chart[chart.length - offset - i - 1]?.id)) throw Error('Inconsistent fragment page')
  const index: IndexStatus = { schemaVersion: 1, profileId: config.profile.id, chainId: 196, deploymentVersion: config.version,
    fromBlock: config.fromBlock, indexedThrough: asOf.number, head, syncing: asOf.number < head.number, generation, lastError: null }
  return { chainId: 196, pool, asOf, index, chart, chartLimit: 500, trades,
    nextCursor: more ? store.saveCursor({ query, through: asOf.number, generation, asOf, offset: offset + 10, expires: Date.now() + 3_600_000 }) : null }
}
