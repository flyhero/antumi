import { PluginHostError, type PluginHostResult } from '@antumi/plugin-sdk'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import { describe, expect, it } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { pages, SHOWN_TASKS } from './pages.js'

type Task = PluginHostResult<'tasks.list'>['tasks'][number]
const task = (fields: Partial<Task> = {}): Task => ({
  id: 't1', title: 'Fix login', details: 'Private notes', status: 'running', agent: null, profileName: null,
  projects: [{ path: '/work/app', branch: 'main', worktreePath: null, reference: false }], dependsOn: [],
  source: null, conversationId: null, awaitingInput: false, createdAt: 1, updatedAt: 1, ...fields
})

describe('list', () => {
  it('gives the page only what it draws', async () => {
    const plugin = testPlugin({ manifest, pages, answers: { 'tasks.list': () => ({ tasks: [task()], total: 7 }) } })
    expect(await plugin.page('tasks', 'list')).toEqual({
      total: 7, rows: [{ id: 't1', title: 'Fix login', status: 'running', awaitingInput: false, projects: ['app'] }]
    })
    expect(plugin.calls).toEqual([{ method: 'tasks.list', params: { limit: SHOWN_TASKS } }])
  })

  it('passes a refusal on to the page', async () => {
    const plugin = testPlugin({ manifest, pages, answers: { 'tasks.list': () => { throw new PluginHostError('failed', 'Antumi is busy') } } })
    await expect(plugin.page('tasks', 'list')).rejects.toThrow('Antumi is busy')
  })
})
