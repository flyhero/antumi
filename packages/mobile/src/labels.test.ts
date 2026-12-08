import { describe, expect, it } from 'vitest'
import { AgentProfile, Task } from '@antumi/protocol'
import { strings } from './i18n'
import { taskWhere } from './labels'

const BUILDER = '99999999-9999-4999-8999-999999999999'
const SQUAD = '88888888-8888-4888-8888-888888888888'
const builder = AgentProfile.parse({ id: BUILDER, name: 'Builder', agent: 'claude', capability: 'develop', archivedAt: null, createdAt: 0, updatedAt: 0 })
const repo = (path: string) => ({ path, worktreePath: null, branch: null, startRef: null, start: null })

function task(fields: Record<string, unknown> = {}): Task {
  return Task.parse({
    id: '00000000-0000-4000-8000-000000000001', title: 'Coupon check', details: '', status: 'pending',
    repos: [repo('/work/app')], dependsOn: [], agent: 'claude', createdAt: 0, updatedAt: 0, ...fields
  })
}

describe('where a task is done and by whom', () => {
  it('names the saved agent ahead of the agent it runs on, and marks a team', () => {
    expect(taskWhere(task())).toBe('Claude Code · app')
    expect(taskWhere(task({ profileId: BUILDER }), [builder])).toBe('Builder · app')
    // The phone does not have that saved agent: the agent it runs on still says where it is done.
    expect(taskWhere(task({ profileId: BUILDER }), [])).toBe('Claude Code · app')
    expect(taskWhere(task({ squadId: SQUAD }), [builder])).toBe(`Claude Code · ${strings.team} · app`)
    expect(taskWhere(task({ agent: null, repos: [] }))).toBe('')
  })
})
