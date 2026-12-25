import { expect, it } from 'vitest'
import { initialAgentCliStatus, type AgentCliStatus } from '@antumi/protocol'
import { mergeCliStatuses } from './agent-cli-state'

it('keeps a newer upgrade notification when an older all-agent check reply arrives', () => {
  const checking = { ...initialAgentCliStatus('codex'), revision: 2, phase: 'idle' as const, currentVersion: '1.0.0' }
  const upgraded = { ...checking, revision: 5, phase: 'succeeded' as const, currentVersion: '2.0.0' }
  const other = { ...initialAgentCliStatus('pi'), revision: 1 }
  expect(mergeCliStatuses({ codex: upgraded }, [checking, other])).toEqual({ codex: upgraded, pi: other })
  expect(mergeCliStatuses({}, [checking])).toEqual({ codex: checking })
})

it('takes an upgrade an older core reports on one agent as done for the other on the same CLI', () => {
  const offered: AgentCliStatus = { ...initialAgentCliStatus('codebuddy'), revision: 4, availability: 'available', currentVersion: '1.0.0', latestVersion: '2.0.0', checkedAt: 1 }
  const upgraded: AgentCliStatus = { ...offered, agent: 'workbuddy', revision: 9, phase: 'succeeded', availability: 'current', currentVersion: '2.0.0', checkedAt: 2 }
  const done = { ...offered, availability: 'current', currentVersion: '2.0.0', checkedAt: 2 }
  const merged = mergeCliStatuses({ codebuddy: offered }, [upgraded])
  expect(merged).toEqual({ codebuddy: done, workbuddy: upgraded })
  // The same stale reply again changes nothing; a later check that finds a release is believed.
  expect(mergeCliStatuses(merged, [offered])).toEqual(merged)
  const newer: AgentCliStatus = { ...offered, revision: 6, currentVersion: '2.0.0', latestVersion: '3.0.0', checkedAt: 3 }
  expect(mergeCliStatuses(merged, [newer]).codebuddy).toEqual(newer)
})
