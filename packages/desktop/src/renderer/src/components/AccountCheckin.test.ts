import { act, createElement } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountCheckin, AccountCheckinClaim, AgentAccount } from '@antumi/protocol'
import { todayIn } from '../account-checkin'
import { AccountCheckinRow } from './AccountCheckin'

const checkin = vi.hoisted(() => ({ status: vi.fn(), claim: vi.fn(), supported: vi.fn(() => true) }))

vi.mock('../core-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core-store')>()
  return { ...actual, accountCheckinStatus: checkin.status, claimAccountCheckin: checkin.claim, useAccountCheckinStatusSupported: checkin.supported }
})

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const account = (creditsUpdatedAt: number): AgentAccount => ({
  id: 'cn', agent: 'workbuddy', label: '国内', email: null, plan: null, signedIn: true, createdAt: 0,
  edition: 'china', credits: true, creditsFrom: 'token', creditsUpdatedAt, checkin: true
})
const reading = (state: AccountCheckin['state']): AccountCheckin => ({ state, day: todayIn('Asia/Shanghai', Date.now()), timezone: 'Asia/Shanghai', streakDays: null, error: null, checkedAt: Date.now() })
const claimed = (state: AccountCheckin['state'], credit: number | null): AccountCheckinClaim => ({ outcome: 'claimed', credit, status: reading(state) })
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
const buttons = (renderer: ReactTestRenderer) => renderer.root.findAllByType('button').map((node) => node.children.join(''))
const claimButton = (renderer: ReactTestRenderer) => renderer.root.findAllByType('button').find((node) => node.children.join('') === '签到')
const onlyButton = (renderer: ReactTestRenderer) => renderer.root.findAllByType('button')[0]!
const text = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON())

beforeEach(() => {
  checkin.status.mockReset()
  checkin.claim.mockReset()
  checkin.supported.mockReset()
  checkin.supported.mockReturnValue(true)
})

// The row before a token switch: a reading for the first token, and a claim on it still out.
async function switchedWhileClaiming() {
  const first = deferred<AccountCheckin | null>()
  const oldClaim = deferred<AccountCheckinClaim | null>()
  checkin.status.mockReturnValueOnce(first.promise)
  checkin.claim.mockReturnValueOnce(oldClaim.promise)
  let renderer: ReactTestRenderer | undefined
  await act(async () => {
    renderer = create(createElement(AccountCheckinRow, { account: account(1) }))
  })
  await act(async () => { first.resolve(reading('available')) })
  await act(async () => { claimButton(renderer!)!.props.onClick() })
  expect(buttons(renderer!)).toContain('签到中…')

  // Another user's token in the same slot: the old reading and button go before the new answer is read.
  const second = deferred<AccountCheckin | null>()
  checkin.status.mockReturnValueOnce(second.promise)
  await act(async () => {
    renderer!.update(createElement(AccountCheckinRow, { account: account(2) }))
  })
  await act(async () => { second.resolve(reading('available')) })
  return { renderer: renderer!, oldClaim }
}

describe('the check-in row across a replaced token', () => {
  it('drops the previous user’s reading and claim button at once, then reads the new account', async () => {
    const first = deferred<AccountCheckin | null>()
    checkin.status.mockReturnValueOnce(first.promise)
    let renderer: ReactTestRenderer | undefined
    await act(async () => {
      renderer = create(createElement(AccountCheckinRow, { account: account(1) }))
    })
    await act(async () => { first.resolve(reading('available')) })
    expect(text(renderer!)).toContain('今日未签到')
    expect(buttons(renderer!)).toContain('签到')

    // Another user's token in the same slot: the old answer and its button go before the new answer is read.
    const second = deferred<AccountCheckin | null>()
    checkin.status.mockReturnValueOnce(second.promise)
    await act(async () => {
      renderer!.update(createElement(AccountCheckinRow, { account: account(2) }))
    })
    expect(text(renderer!)).not.toContain('今日未签到')
    expect(buttons(renderer!)).not.toContain('签到')
    expect(text(renderer!)).toContain('正在查询签到状态…')

    await act(async () => { second.resolve(reading('checked-in')) })
    expect(text(renderer!)).toContain('今日已签到')
    expect(buttons(renderer!)).not.toContain('签到')
    act(() => renderer!.unmount())
  })

  it('leaves the new account’s button usable when the old request lands late', async () => {
    const { renderer, oldClaim } = await switchedWhileClaiming()
    expect(claimButton(renderer)?.props.disabled).toBe(false)

    // The claim made with the replaced token answers: it must not touch the new account's button or feedback.
    await act(async () => { oldClaim.resolve(claimed('checked-in', 5)) })
    expect(claimButton(renderer)?.props.disabled).toBe(false)
    expect(text(renderer)).not.toContain('签到成功')
    act(() => renderer.unmount())
  })

  it('does not clear the new account’s busy state when the old request finishes', async () => {
    const { renderer, oldClaim } = await switchedWhileClaiming()
    const newClaim = deferred<AccountCheckinClaim | null>()
    checkin.claim.mockReturnValueOnce(newClaim.promise)
    await act(async () => { claimButton(renderer)!.props.onClick() })
    expect(buttons(renderer)).toContain('签到中…')
    expect(onlyButton(renderer).props.disabled).toBe(true)

    // The old claim ends while the new one is still out: the new button stays busy.
    await act(async () => { oldClaim.resolve(claimed('checked-in', 5)) })
    expect(buttons(renderer)).toContain('签到中…')
    expect(onlyButton(renderer).props.disabled).toBe(true)

    await act(async () => { newClaim.resolve(claimed('checked-in', 3)) })
    expect(text(renderer)).toContain('签到成功，得 3 积分')
    expect(text(renderer)).toContain('今日已签到')
    act(() => renderer.unmount())
  })

  it('claims on the new account and shows what the claim answered', async () => {
    const first = deferred<AccountCheckin | null>()
    checkin.status.mockReturnValueOnce(first.promise)
    let renderer: ReactTestRenderer | undefined
    await act(async () => {
      renderer = create(createElement(AccountCheckinRow, { account: account(2) }))
    })
    await act(async () => { first.resolve(reading('available')) })
    checkin.claim.mockResolvedValueOnce(claimed('checked-in', 5))
    await act(async () => { claimButton(renderer!)!.props.onClick() })
    expect(text(renderer!)).toContain('签到成功，得 5 积分')
    expect(text(renderer!)).toContain('今日已签到')
    expect(buttons(renderer!)).not.toContain('签到')
    act(() => renderer!.unmount())
  })
})
