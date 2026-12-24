import type { AddressInfo } from 'node:net'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { mockVendor } from '../scripts/mock-vendor.mjs'
import { createHandlers } from './handlers.js'

// 23:59 on the 1st in UTC, already the 2nd where the service is.
const AT = Date.UTC(2026, 0, 1, 23, 59)
let vendor: ReturnType<typeof mockVendor>
let endpoint: string
beforeEach(async () => {
  vendor = mockVendor({ now: () => AT })
  await new Promise<void>((resolve) => { vendor.server.listen(0, '127.0.0.1', resolve) })
  endpoint = `http://127.0.0.1:${(vendor.server.address() as AddressInfo).port}`
})
afterEach(async () => { await new Promise((resolve) => vendor.server.close(resolve)) })

const plugin = (token = 'demo-a') => testPlugin({ manifest, ...createHandlers(), locale: 'en', settings: { endpoint }, secrets: { token } })
const claim = { expectedSubject: 'acct_7f31', expectedDay: '2026-01-02' }

describe('points', () => {
  it('says whose they are', async () => {
    expect(await plugin().quota('points')).toEqual({ subject: 'acct_7f31', wallet: { balance: '1240 points' } })
    expect(await plugin('demo-b').quota('points')).toEqual({ subject: 'acct_c052', wallet: { balance: '80 points' } })
    await expect(plugin('wrong').quota('points')).rejects.toThrow('access token is not valid')
  })
})

describe('the daily check-in', () => {
  it('is looked up without submitting anything', async () => {
    expect(await plugin().inspectCheckin('daily')).toEqual({ state: 'available', subject: 'acct_7f31', serviceDay: '2026-01-02', streakDays: 6 })
    expect(vendor.posts).toBe(0)
  })

  it('is claimed once, and says so afterwards', async () => {
    expect(await plugin().claimCheckin('daily', claim)).toEqual({ state: 'claimed', subject: 'acct_7f31', serviceDay: '2026-01-02', streakDays: 7, reward: { amount: 200, unit: 'points' } })
    expect(await plugin().inspectCheckin('daily')).toMatchObject({ state: 'done', streakDays: 7 })
    expect(await plugin().quota('points')).toMatchObject({ wallet: { balance: '1440 points' } })
    expect(await plugin().claimCheckin('daily', claim)).toEqual({ state: 'done', subject: 'acct_7f31', serviceDay: '2026-01-02' })
  })

  it('reports the day the service credited when midnight fell after the account check', async () => {
    let reads = 0
    vendor.day = () => ++reads === 1 ? claim.expectedDay : '2026-01-03'
    expect(await plugin().claimCheckin('daily', claim)).toMatchObject({ state: 'claimed', serviceDay: '2026-01-03' })
    expect(vendor.posts).toBe(1)
  })

  it('submits nothing for another account or another day', async () => {
    expect(await plugin('demo-b').claimCheckin('daily', claim)).toMatchObject({ state: 'failed', subject: 'acct_c052' })
    expect(await plugin().claimCheckin('daily', { ...claim, expectedDay: '2026-01-01' })).toMatchObject({ state: 'failed' })
    expect(vendor.posts).toBe(0)
  })

  it('says it does not know when the answer is lost, having sent one', async () => {
    vendor.mode = 'lost'
    expect(await plugin().claimCheckin('daily', claim)).toEqual({ state: 'unconfirmed', subject: 'acct_7f31' })
    expect(vendor.posts).toBe(1)
    expect(await plugin().inspectCheckin('daily')).toMatchObject({ state: 'done' })
  })

  it('leaves a verification to the user', async () => {
    vendor.mode = 'captcha'
    expect(await plugin().claimCheckin('daily', claim)).toMatchObject({ state: 'captcha', message: expect.stringContaining('website') })
    vendor.mode = 'refused'
    expect(await plugin().claimCheckin('daily', claim)).toMatchObject({ state: 'failed' })
    expect(vendor.posts).toBe(2)
  })
})
