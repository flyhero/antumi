import { expect, it } from 'vitest'
import { planRunMode } from './plan-run-mode'

it('carries a plan out in the mode picked last, or in one its host\'s agent has', () => {
  expect(planRunMode('bypass', ['ask', 'acceptEdits', 'bypass'])).toEqual({ modes: ['acceptEdits', 'ask', 'bypass'], mode: 'bypass' })
  expect(planRunMode('bypass', ['auto', 'ask']).mode).toBe('auto')
  expect(planRunMode('auto', ['ask', 'acceptEdits']).mode).toBe('acceptEdits')
  expect(planRunMode('auto', ['workspace-write'])).toEqual({ modes: [], mode: 'ask' })
})
