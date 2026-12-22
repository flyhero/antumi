import { describe, expect, it } from 'vitest'
import {
  AUTO_CONFIRM_MULTIPLIER, DEFAULT_APPROVAL_WAIT_MS, RemoteWaitEvent, RemoteWaitKind, RemoteWaitMode,
  RemoteWorkWait, autoConfirmReason, checkWaitTransition, waitEvent, waitExpired
} from './remote-work-wait'

describe('remote-work-wait', () => {
  it('carries the two wait modes the PRD names (D8②)', () => {
    expect(RemoteWaitMode.options).toEqual(['wait', 'autoConfirm'])
    expect(DEFAULT_APPROVAL_WAIT_MS).toBe(30 * 60_000)
    expect(AUTO_CONFIRM_MULTIPLIER).toBe(2)
  })

  it('marks a wait as an approval or a question (FR-04)', () => {
    expect(RemoteWaitKind.options).toEqual(['approval', 'question'])
  })

  it('moves a wait forward only: waiting to handled, expired or autoConfirmed', () => {
    expect(checkWaitTransition('waiting', 'handled')).toBeNull()
    expect(checkWaitTransition('waiting', 'expired')).toBeNull()
    expect(checkWaitTransition('waiting', 'autoConfirmed')).toBeNull()
    expect(checkWaitTransition('handled', 'waiting')).toBe('wait-not-open')
    expect(checkWaitTransition('expired', 'handled')).toBe('wait-not-open')
    expect(checkWaitTransition('autoConfirmed', 'expired')).toBe('wait-not-open')
  })

  it('records what the audit needs of a wait (FR-10)', () => {
    const event = waitEvent({ workId: 'w-1', kind: 'approval', mode: 'wait', waitedMs: 60_000, outcome: 'handled' })
    expect(event).toMatchObject({ workId: 'w-1', kind: 'approval', mode: 'wait', waitedMs: 60_000, outcome: 'handled' })
    expect(RemoteWaitEvent.parse(event).outcome).toBe('handled')
  })

  it('says which mode expires and which auto-confirms', () => {
    expect(waitExpired({ mode: 'wait' }, 30 * 60_000)).toBe(true)
    expect(waitExpired({ mode: 'wait' }, 29 * 60_000)).toBe(false)
    expect(waitExpired({ mode: 'autoConfirm' }, 60 * 60_000)).toBe(true)
    expect(waitExpired({ mode: 'autoConfirm' }, 59 * 60_000)).toBe(false)
  })

  it('names the preset an auto-confirm settles with (FR-04)', () => {
    expect(autoConfirmReason('approval')).toBe('审批按拒绝自动确认')
    expect(autoConfirmReason('question')).toBe('远端未确认')
  })

  it('holds one wait per work, with its times', () => {
    const wait = RemoteWorkWait.parse({
      id: 'wait-1', workId: 'w-1', kind: 'approval', mode: 'wait', state: 'waiting',
      startedAt: 100, endedAt: null, autoConfirmedAt: null
    })
    expect(wait.state).toBe('waiting')
    expect(RemoteWorkWait.safeParse({ ...wait, state: 'backwards' }).success).toBe(false)
  })
})