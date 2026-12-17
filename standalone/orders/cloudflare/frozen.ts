// Temporary cutover version only. It cannot sign, update orders or restart polling.
// The operator keeps the previous deployment available until the new writer takes ownership.
import { DurableObject } from 'cloudflare:workers'
import type { ObjectState, OrdersEnv } from './runtime.ts'
import { actorName } from './config.ts'

export class SodaOrders extends DurableObject {
  readonly #state: ObjectState
  constructor(state: ObjectState, env: OrdersEnv) { super(state, env); this.#state = state }
  async alarm(): Promise<void> {
    await this.#state.storage.deleteAlarm()
    await this.#state.storage.sync()
  }
  async fetch(): Promise<Response> {
    await this.alarm()
    return Response.json({ code: 'ORDERS_MIGRATING' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } })
  }
}
export default {
  async fetch(request: Request, env: OrdersEnv): Promise<Response> {
    return env.ORDERS.get(env.ORDERS.idFromName(actorName())).fetch(request)
  },
}
