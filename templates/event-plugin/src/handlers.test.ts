import { PluginHostError, type PluginHostResult } from '@antumi/plugin-sdk'
import { testPlugin, type TestPluginOptions } from '@antumi/plugin-sdk/testing'
import { describe, expect, it } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { createHandlers } from './handlers.js'
import { postJson } from './notify.js'

const URL_SECRET = 'https://hooks.example.test/T000/secret-token'

const task = (id: string, title: string): PluginHostResult<'tasks.get'>['task'] => ({
  id, title, details: '', status: 'review', agent: null, profileName: null, projects: [], dependsOn: [],
  source: null, conversationId: null, awaitingInput: false, createdAt: 1, updatedAt: 1
})
const tasks = [task('t1', 'Fix login'), task('t2', 'Ship docs')]

// The plugin as Antumi runs it, with two tasks and a webhook set; what it would post lands in posts.
function setup(options: Partial<TestPluginOptions> = {}) {
  const posts: { url: string; text: string }[] = []
  const plugin = testPlugin({
    manifest, ...createHandlers(async (url, text) => { posts.push({ url, text }) }),
    answers: {
      'tasks.get': ({ id }) => {
        const found = tasks.find((each) => each.id === id)
        if (!found) throw new PluginHostError('not-found', 'no such task')
        return { task: found }
      }
    },
    secrets: { webhookUrl: URL_SECRET }, locale: 'en', ...options
  })
  return { posts, plugin }
}

describe('review notice', () => {
  it('posts when a task moves to review, and not for other moves', async () => {
    const { posts, plugin } = setup()
    await plugin.event('task.statusChanged', { taskId: 't1', before: 'running', after: 'review' })
    await plugin.event('task.statusChanged', { taskId: 't1', before: 'review', after: 'running' })
    await plugin.event('task.statusChanged', { taskId: 't1', before: 'review', after: 'done' })
    expect(posts).toEqual([{ url: URL_SECRET, text: 'Task "Fix login" is waiting for review' }])
  })

  it('also posts for done when the setting is on, in the interface language', async () => {
    const { posts, plugin } = setup({ settings: { alsoDone: true }, locale: 'zh-CN' })
    await plugin.event('task.statusChanged', { taskId: 't2', before: 'review', after: 'done' })
    expect(posts.map((post) => post.text)).toEqual(['任务「Ship docs」已完成'])
  })

  it('skips a deleted task and stays quiet without a webhook', async () => {
    const deleted = setup()
    await deleted.plugin.event('task.statusChanged', { taskId: 'gone', before: 'running', after: 'review' })
    const unset = setup({ secrets: {} })
    await unset.plugin.event('task.statusChanged', { taskId: 't1', before: 'running', after: 'review' })
    expect([...deleted.posts, ...unset.posts]).toEqual([])
    expect(unset.plugin.calls).toEqual([])
  })

  it('tests the webhook, and tells the user when none is set', async () => {
    const { posts, plugin } = setup()
    expect(await plugin.command('sendTest')).toEqual({ notice: 'Test message sent' })
    expect(posts).toHaveLength(1)
    await expect(setup({ secrets: {} }).plugin.command('sendTest')).rejects.toThrow('Set a webhook URL')
    await expect(setup({ secrets: { webhookUrl: 'http://insecure.test/x' } }).plugin.command('sendTest')).rejects.toThrow('not accepted')
    await expect(setup({ secrets: { webhookUrl: 'not a url' } }).plugin.command('sendTest')).rejects.toThrow('not accepted')
  })

  it('accepts http only on this machine', async () => {
    for (const local of ['http://127.0.0.1:8787/hook', 'http://localhost:8787/hook', 'http://[::1]:8787/hook']) {
      const { posts, plugin } = setup({ secrets: { webhookUrl: local } })
      await plugin.command('sendTest')
      expect(posts.map((post) => post.url)).toEqual([local])
    }
  })

  it('notifies about the task a menu was opened on, and explains from the palette', async () => {
    const { posts, plugin } = setup()
    expect(await plugin.command('notifyTask', { target: { kind: 'task', id: 't2' } })).toEqual({ notice: 'Notified' })
    expect(posts[0]?.text).toBe('Reminder: task "Ship docs" needs a look')
    expect(await plugin.command('notifyTask')).toEqual({ notice: "Use this command from a task's menu" })
    expect(await plugin.command('notifyTask', { target: { kind: 'task', id: 'gone' } })).toEqual({ notice: 'That task no longer exists' })
    expect(posts).toHaveLength(1)
  })
})

describe('posting', () => {
  const signal = new AbortController().signal
  it('sends the text as JSON and refuses redirects', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = []
    const fake: typeof fetch = async (url, init) => { seen.push({ url: String(url), init }); return new Response('ok') }
    await postJson(fake)(URL_SECRET, 'hello', signal)
    expect(seen[0]?.url).toBe(URL_SECRET)
    expect(seen[0]?.init).toMatchObject({ method: 'POST', body: '{"text":"hello"}', redirect: 'error' })
  })

  it('reports a refusal or a network failure without the address', async () => {
    const refusing: typeof fetch = async () => new Response('no', { status: 404 })
    const broken: typeof fetch = async (url) => { throw new TypeError(`fetch failed for ${String(url)}`) }
    const refused: unknown = await postJson(refusing)(URL_SECRET, 'x', signal).catch((error: unknown) => error)
    const failed: unknown = await postJson(broken)(URL_SECRET, 'x', signal).catch((error: unknown) => error)
    expect(refused).toMatchObject({ name: 'PluginError', message: expect.stringContaining('404') })
    expect(failed).toMatchObject({ name: 'PluginError' })
    for (const error of [refused, failed]) expect(String(error)).not.toContain('secret-token')
  })
})
