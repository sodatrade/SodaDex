import type { OrderOperation } from './http.ts'

// Network bodies are parsed outside the queue. State refresh, admission and execution share one writer.
export class OrderLoop {
  #tail: Promise<void> = Promise.resolve()
  #timer?: NodeJS.Timeout
  #tickPending = false
  #closed = false
  readonly interval: number
  readonly hasWork: () => boolean
  readonly tick: () => Promise<void>
  constructor(interval: number, hasWork: () => boolean, tick: () => Promise<void>) {
    this.interval = interval
    this.hasWork = hasWork
    this.tick = tick
  }
  run: OrderOperation = operation => {
    if (this.#closed) return Promise.reject(Error('Stopping'))
    const result = this.#tail.then(operation).finally(() => this.schedule())
    this.#tail = result.then(() => {}, () => {})
    return result
  }
  schedule(): void {
    if (this.#closed || !this.hasWork()) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    } else if (!this.#timer && !this.#tickPending) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined
        this.#tickPending = true
        void this.run(async () => {
          this.#tickPending = false
          if (!this.#closed && this.hasWork()) await this.tick()
        }).catch(() => console.warn('Order cycle deferred'))
      }, this.interval)
    }
  }
  stop(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    return this.#tail
  }
}
