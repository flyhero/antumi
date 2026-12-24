import { expect, it, vi } from 'vitest'
import { ConversationProjects } from './conversation-projects'
import { Conversation } from '@antumi/protocol'

const conversation = (projectPaths: string[]) => Conversation.parse({
  id: '0b5c3a1e-7f2d-4c8e-9a61-2d4f8e7c1b30', title: 'T', titleLocked: true, agent: 'claude', workspacePath: '/w', projectPaths, managedWorkspace: false,
  sessionId: null, createdAt: 1, updatedAt: 1
})

it('asks which project a conversation works in once, until its folders change', async () => {
  let current = conversation(['/work/app'])
  const resolve = vi.fn(async (each: Conversation) => each.projectPaths[0] ?? null)
  const projects = new ConversationProjects({ get: (id) => { if (id !== 'c1') throw new Error('gone'); return current }, resolve })
  expect(await Promise.all([projects.of('c1'), projects.of('c1')])).toEqual(['/work/app', '/work/app'])
  current = { ...current, title: 'Renamed' }
  expect(await projects.of('c1')).toBe('/work/app')
  expect(resolve).toHaveBeenCalledTimes(1)
  current = conversation(['/work/other'])
  expect(await projects.of('c1')).toBe('/work/other')
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(await projects.of('gone')).toBeNull()
})

it('is none where git cannot say', async () => {
  const projects = new ConversationProjects({ get: () => conversation(['/work/app']), resolve: async () => { throw new Error('locked') } })
  expect(await projects.of('c1')).toBeNull()
})
