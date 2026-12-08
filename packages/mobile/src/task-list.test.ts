import { describe, expect, it } from 'vitest'
import { AgentProfile, Task } from '@antumi/protocol'
import { ALL_TASK_FILTERS, filterAndSortTasks, taskAssigneeKey, taskAssigneeName, taskDependentsOf, taskFilterOptions, taskRedoneAs } from './task-list'

const BUILDER = '99999999-9999-4999-8999-999999999999'
const SQUAD = '88888888-8888-4888-8888-888888888888'

const builder = AgentProfile.parse({ id: BUILDER, name: 'Builder', agent: 'claude', capability: 'develop', archivedAt: null, createdAt: 0, updatedAt: 0 })

const repo = (path: string) => ({ path, worktreePath: null, branch: null, startRef: null, start: null })

function task(fields: Record<string, unknown> = {}): Task {
  return Task.parse({
    id: '00000000-0000-4000-8000-000000000001', title: 'Coupon check', details: '', status: 'pending',
    repos: [repo('/shop')], dependsOn: [], agent: 'claude', createdAt: 0, updatedAt: 0, ...fields
  })
}

const login = task({ id: '11111111-1111-4111-8111-111111111111', title: 'Fix login', details: 'The login page throws', repos: [repo('/work/app')], updatedAt: 30, createdAt: 10 })
const deploy = task({ id: '22222222-2222-4222-8222-222222222222', title: 'Deploy', status: 'done', agent: 'claude', profileId: BUILDER, repos: [repo('/work/site')], updatedAt: 20, createdAt: 20 })
const team = task({ id: '33333333-3333-4333-8333-333333333333', title: 'Team work', status: 'review', agent: 'codex', squadId: SQUAD, repos: [repo('/work/team')], updatedAt: 10, createdAt: 30 })

describe('filtering and sorting the task board', () => {
  it('matches a keyword against the title, details, project, assignee and short id', () => {
    const ids = (query: string) => filterAndSortTasks([login, deploy, team], [builder], query, ALL_TASK_FILTERS, 'en').map((each) => each.id)
    expect(ids('login')).toEqual([login.id])
    expect(ids('throws')).toEqual([login.id])
    expect(ids('site')).toEqual([deploy.id])
    expect(ids('builder')).toEqual([deploy.id])
    expect(ids('codex')).toEqual([team.id])
    expect(ids(login.id.slice(0, 8))).toEqual([login.id])
  })

  it('leaves out what the status, project and assignee filters do not name', () => {
    const ids = (filters: Partial<typeof ALL_TASK_FILTERS>) => filterAndSortTasks([login, deploy, team], [builder], '', { ...ALL_TASK_FILTERS, ...filters }, 'en').map((each) => each.id)
    expect(ids({ status: 'done' })).toEqual([deploy.id])
    expect(ids({ project: '/work/team' })).toEqual([team.id])
    expect(ids({ assignee: `profile:${BUILDER}` })).toEqual([deploy.id])
    expect(ids({ assignee: 'agent:claude' })).toEqual([login.id])
    expect(ids({ assignee: 'squad' })).toEqual([team.id])
    expect(ids({ status: 'abandoned' })).toEqual([])
  })

  it('sorts by latest update, by creation or by title', () => {
    const ids = (sort: 'updated' | 'created' | 'title') => filterAndSortTasks([team, login, deploy], [builder], '', { ...ALL_TASK_FILTERS, sort }, 'en').map((each) => each.id)
    expect(ids('updated')).toEqual([login.id, deploy.id, team.id])
    expect(ids('created')).toEqual([team.id, deploy.id, login.id])
    expect(ids('title')).toEqual([deploy.id, login.id, team.id])
  })
})

describe('who a task is given to', () => {
  it('names the saved agent, the agent, or the team', () => {
    expect(taskAssigneeKey(login)).toBe('agent:claude')
    expect(taskAssigneeKey(deploy)).toBe(`profile:${BUILDER}`)
    expect(taskAssigneeKey(team)).toBe('squad')
    expect(taskAssigneeKey(task({ agent: null }))).toBeNull()
    expect(taskAssigneeName(login, [builder], 'en')).toBe('Claude Code')
    expect(taskAssigneeName(deploy, [builder], 'en')).toBe('Builder')
    expect(taskAssigneeName(team, [builder], 'en')).toBe('Team')
    // A saved agent the phone does not have shows as the agent it runs on.
    expect(taskAssigneeName(deploy, [], 'en')).toBe('Claude Code')
  })

  it('offers the projects and assignees the tasks name', () => {
    const options = taskFilterOptions([login, deploy, team, task({ agent: null })], [builder], 'en')
    expect(options.projects).toEqual(['/shop', '/work/app', '/work/site', '/work/team'])
    expect(options.assignees).toEqual([
      { value: `profile:${BUILDER}`, label: 'Builder' },
      { value: 'agent:claude', label: 'Claude Code' },
      { value: 'squad', label: 'Team' }
    ])
  })
})

describe('what a task builds on, and what took it over', () => {
  it('finds the tasks that wait on this one, and the task redone from it', () => {
    const dependent = task({ id: '44444444-4444-4444-8444-444444444444', dependsOn: [login.id], updatedAt: 40 })
    const redone = task({ id: '55555555-5555-4555-8555-555555555555', derivedFrom: login.id })
    expect(taskDependentsOf(login.id, [login, dependent, deploy]).map((each) => each.id)).toEqual([dependent.id])
    expect(taskDependentsOf(team.id, [login, dependent])).toEqual([])
    expect(taskRedoneAs(login.id, [login, redone])?.id).toBe(redone.id)
    expect(taskRedoneAs(team.id, [login, redone])).toBeNull()
  })
})
