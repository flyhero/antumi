import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebScanSignIns } from './web-scan-sign-in'

describe('WebScanSignIns', () => {
  let scans: WebScanSignIns
  beforeEach(() => {
    vi.useFakeTimers()
    scans = new WebScanSignIns(Date.now)
  })
  afterEach(() => { vi.useRealTimers() })
  const add = (token = 't1') => scans.add('Chrome', 'http://localhost:7840', token)

  it('is answered once', async () => {
    const code = add()
    expect(code).toMatch(/^\d{8}$/)
    const waiting = scans.wait('t1')
    const allowed = scans.allow(code)
    expect(allowed).toMatchObject({ name: 'Chrome', tokenHash: 't1' })
    expect(() => scans.allow(code)).toThrow('no browser is waiting')
    expect(() => scans.look(code)).toThrow('no browser is waiting')
    allowed.signedIn(true)
    expect(await waiting).toBe('allowed')
  })

  it('tells the page of a sign-in that could not be saved', async () => {
    const code = add()
    const waiting = scans.wait('t1')
    scans.allow(code).signedIn(false)
    expect(await waiting).toBe('expired')
  })

  it('tells a refusal to a page between two waits', async () => {
    const code = add()
    scans.refuse(code)
    expect(await scans.wait('t1')).toBe('refused')
    expect(() => scans.allow(code)).toThrow('no browser is waiting')
  })

  it('has the page ask again before a proxy gives up, until the code expires', async () => {
    const code = add()
    for (let round = 0; round < 7; round++) {
      const waiting = scans.wait('t1')
      await vi.advanceTimersByTimeAsync(25_000)
      expect(await waiting).toBe('waiting')
    }
    const last = scans.wait('t1')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await last).toBe('expired')
    expect(() => scans.look(code)).toThrow('no browser is waiting')
  })

  it('holds one wait per page', async () => {
    const code = add()
    const first = scans.wait('t1')
    const second = scans.wait('t1')
    expect(await first).toBe('waiting')
    scans.refuse(code)
    expect(await second).toBe('refused')
  })

  it('lets the oldest go when too many are open', async () => {
    const first = add('t0')
    const waiting = scans.wait('t0')
    for (let index = 1; index <= 16; index++) add(`t${index}`)
    expect(await waiting).toBe('expired')
    expect(() => scans.look(first)).toThrow('no browser is waiting')
    expect(vi.getTimerCount()).toBe(0)
  })
})
