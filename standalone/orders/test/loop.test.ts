import { afterEach, expect, it, vi } from 'vitest'
import { OrderLoop } from '../src/loop.ts'

afterEach(() => { vi.useRealTimers() })
it('serializes admission, scheduled execution and shutdown, even when an operation fails', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  let finish!: () => void
  const wait = new Promise<void>(resolve => { finish = resolve })
  const loop = new OrderLoop(10000, () => true, async () => { events.push('keeper') })
  loop.schedule()
  const saving = loop.run(async () => { events.push('start'); await wait; events.push('saved') })
  await vi.advanceTimersByTimeAsync(10000)
  expect(events).toEqual(['start'])
  finish()
  await saving
  await expect(loop.run(async () => { throw Error('invalid') })).rejects.toThrow('invalid')
  await loop.run(async () => { events.push('read') })
  await loop.stop()
  await vi.advanceTimersByTimeAsync(20000)
  await expect(loop.run(async () => {})).rejects.toThrow('Stopping')
  expect(events).toEqual(['start', 'saved', 'keeper', 'read'])
})
it('stays idle without work, starts after admission, and retries exactly once per interval', async () => {
  vi.useFakeTimers()
  const tick = vi.fn(async () => {})
  let active = false
  const loop = new OrderLoop(10000, () => active, tick)
  loop.schedule()
  await vi.advanceTimersByTimeAsync(20000)
  expect(tick).not.toHaveBeenCalled()
  await loop.run(async () => { active = true })
  await vi.advanceTimersByTimeAsync(20000)
  expect(tick).toHaveBeenCalledTimes(2)
  await loop.run(async () => { active = false })
  await vi.advanceTimersByTimeAsync(20000)
  expect(tick).toHaveBeenCalledTimes(2)
  await loop.stop()
})

it('retries an unavailable work probe without changing an acknowledged write', async () => {
  vi.useFakeTimers()
  const probe = vi.fn().mockRejectedValueOnce(Error('Postgres busy')).mockResolvedValue(true)
  const tick = vi.fn(async () => {})
  const loop = new OrderLoop(10000,probe,tick)
  await expect(loop.run(async () => 'committed')).resolves.toBe('committed')
  await vi.advanceTimersByTimeAsync(10000)
  expect(tick).toHaveBeenCalledTimes(1)
  await loop.stop()
})
