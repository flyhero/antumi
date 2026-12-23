import { PluginHostError, type PluginHostResult } from '@antumi/plugin-sdk'
import { testPlugin } from '@antumi/plugin-sdk/testing'
import { describe, expect, it } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { createHandlers, SHOWN_FILES } from './handlers.js'

type Changes = PluginHostResult<'workspace.changes'>['projects'][number]
type Task = PluginHostResult<'tasks.list'>['tasks'][number]

const file = (path: string, state: Changes['files'][number]['state'] = 'modified', extra: Partial<Changes['files'][number]> = {}) => ({ path, oldPath: null, state, additions: 1, deletions: 0, ...extra })
const project = (path: string, files: Changes['files'], truncated = false): Changes => ({ path, branch: 'main', commits: 1, files, truncated })
const inReview = (title: string): Task => ({
  id: title, title, details: '', status: 'review', agent: null, profileName: null, projects: [], dependsOn: [],
  source: null, conversationId: null, awaitingInput: false, createdAt: 1, updatedAt: 1
})

// The plugin as Antumi runs it: answers for the calls it makes, its results checked against Antumi's
// own limits, node types and declared commands.
function setup({ changes = [], tasks = [], total = tasks.length, locale = 'en' }: { changes?: Changes[] | PluginHostError; tasks?: Task[]; total?: number; locale?: string } = {}) {
  return testPlugin({
    manifest, ...createHandlers(), locale,
    answers: {
      'workspace.changes': () => {
        if (changes instanceof PluginHostError) throw changes
        return { projects: changes }
      },
      'tasks.list': () => ({ tasks, total }),
      'ui.setBadge': () => ({}),
      'ui.clearBadge': () => ({ cleared: true })
    }
  })
}
const task = { kind: 'task' as const, id: 't1' }

describe('changes panel', () => {
  it('groups files by state with counts, in a stable order', async () => {
    const plugin = setup({ changes: [project('/work/app', [file('a.ts', 'deleted'), file('b.ts'), file('c.ts', 'added'), file('d.ts'), file('e.ts', 'renamed', { oldPath: 'old.ts' })])] })
    const view = await plugin.view('changes', task)
    expect(view.children.filter((node) => node.type === 'section').map((node) => node.title)).toEqual(['Added · 1', 'Modified · 2', 'Renamed · 1', 'Deleted · 1'])
    expect(view.children.slice(0, 2)).toEqual([{ type: 'stat', label: 'Files', value: '5' }, { type: 'stat', label: 'Projects', value: '1' }])
    const renamed = view.children.find((node) => node.type === 'section' && node.title === 'Renamed · 1')
    expect(renamed).toMatchObject({ children: [{ type: 'list', items: [{ title: 'e.ts', subtitle: '← old.ts · +1 −0' }] }] })
  })

  it('asks for a conversation by its own id, and offers no badge there', async () => {
    const plugin = setup({ changes: [project('/work/app', [file('a.ts')])] })
    const view = await plugin.view('changes', { kind: 'conversation', id: 'c1' })
    expect(plugin.calls).toEqual([{ method: 'workspace.changes', params: { conversationId: 'c1' } }])
    expect(view.title).toBe('Uncommitted changes')
    expect(view.children.some((node) => node.type === 'actions')).toBe(false)
  })

  it('names the project when there are several', async () => {
    const plugin = setup({ changes: [project('/work/api', [file('a.ts')]), project('/work/web', [file('b.ts')])] })
    const view = await plugin.view('changes', task)
    expect(view.children[1]).toEqual({ type: 'stat', label: 'Projects', value: '2' })
    expect(JSON.stringify(view)).toContain('web · +1 −0')
  })

  it('shows at most 100 files and says how many are not shown', async () => {
    const files = Array.from({ length: 130 }, (_, index) => file(`src/f${index}.ts`, index < 90 ? 'modified' : 'added'))
    const plugin = setup({ changes: [project('/work/app', files)] })
    const view = await plugin.view('changes', task)
    const items = view.children.flatMap((node) => node.type === 'section' ? node.children : []).flatMap((node) => node.type === 'list' ? node.items : [])
    expect(items).toHaveLength(SHOWN_FILES)
    expect(view.children).toContainEqual({ type: 'detail', markdown: 'Showing the first 100 files; 30 more are not shown.' })
    expect(view.children[0]).toEqual({ type: 'stat', label: 'Files', value: '130' })
  })

  it('says the count is a lower bound when Antumi cut the list', async () => {
    const plugin = setup({ changes: [project('/work/app', Array.from({ length: 500 }, (_, index) => file(`f${index}`)), true)], locale: 'zh-CN' })
    const view = await plugin.view('changes', task)
    expect(view.children[0]).toEqual({ type: 'stat', label: '文件', value: '500+', tone: 'warning' })
    expect(JSON.stringify(view)).toContain('每个项目最多给出 500 个文件')
  })

  it('says so when there are no changes, or no workspace, or no target', async () => {
    const empty = await setup({ changes: [project('/work/app', [])] }).view('changes', task)
    expect(empty.children).toEqual([{ type: 'detail', markdown: 'No changed files yet.' }])
    const gone = await setup({ changes: new PluginHostError('not-found', 'gone') }).view('changes', task)
    expect(JSON.stringify(gone)).toContain('No workspace found')
    const none = await setup().view('changes')
    expect(JSON.stringify(none)).toContain('follows a task')
  })

  it('keeps the end of a path too long for a title', async () => {
    const long = `${'dir/'.repeat(60)}name.ts`
    const plugin = setup({ changes: [project('/work/app', [file(long)])] })
    const view = await plugin.view('changes', task)
    const section = view.children.find((node) => node.type === 'section')
    const item = section?.type === 'section' && section.children[0]?.type === 'list' ? section.children[0].items[0] : undefined
    expect(item?.title).toHaveLength(120)
    expect(item?.title.endsWith('name.ts')).toBe(true)
  })
})

describe('review card', () => {
  it('counts tasks in review without a target', async () => {
    const plugin = setup({ tasks: [inReview('Fix login')], total: 13 })
    const view = await plugin.view('review')
    expect(plugin.calls).toEqual([{ method: 'tasks.list', params: { status: ['review'], limit: 10 } }])
    expect(view.children[0]).toEqual({ type: 'stat', label: 'In review', value: '13', tone: 'warning' })
    expect(JSON.stringify(view)).toContain('12 more tasks are not shown')
  })

  it('says when nothing waits', async () => {
    const view = await setup().view('review')
    expect(view.children[1]).toMatchObject({ type: 'list', items: [], empty: 'No task is waiting for review.' })
  })
})

describe('badge command', () => {
  it('badges the task with its file count', async () => {
    const plugin = setup({ changes: [project('/work/app', [file('a.ts'), file('b.ts')]), project('/work/web', [file('c.ts')])] })
    const result = await plugin.command('badgeCount', { target: task })
    expect(plugin.calls.at(-1)).toEqual({ method: 'ui.setBadge', params: { target: task, text: '3 files', tone: 'neutral' } })
    expect(result).toEqual({ notice: 'Badged the task with 3 files' })
  })

  it('warns when the count is cut, and clears the badge when nothing changed', async () => {
    const cut = setup({ changes: [project('/work/app', Array.from({ length: 500 }, (_, index) => file(`f${index}`)), true)], locale: 'zh-CN' })
    await cut.command('badgeCount', { target: task })
    expect(cut.calls.at(-1)).toEqual({ method: 'ui.setBadge', params: { target: task, text: '500+ 个文件', tone: 'warning' } })
    const none = setup()
    const result = await none.command('badgeCount', { target: task })
    expect(none.calls.at(-1)).toEqual({ method: 'ui.clearBadge', params: { target: task } })
    expect(result).toEqual({ notice: 'No changed files; the badge is cleared' })
  })

  it('refuses to run without a task', async () => {
    const plugin = setup()
    await expect(plugin.command('badgeCount')).rejects.toThrow('Press this button')
    await expect(plugin.command('badgeCount', { target: { kind: 'conversation', id: 'c1' } })).rejects.toThrow('Press this button')
    expect(plugin.calls).toEqual([])
  })
})

// Every view above passed Antumi's checks too; these are the largest ones.
describe('at their largest', () => {
  it('takes a full panel, with 500 files cut to 100 and long paths', async () => {
    const files = Array.from({ length: 500 }, (_, index) => file(`packages/some/deep/path/file-${index}.ts`, index % 2 ? 'added' : 'modified', { additions: 1000, deletions: 1000 }))
    await expect(setup({ changes: [project('/work/app', files, true)] }).view('changes', task)).resolves.toBeDefined()
  })

  it('takes the overview card', async () => {
    await expect(setup({ tasks: Array.from({ length: 10 }, (_, index) => inReview(`Task ${index}`)), total: 40 }).view('review')).resolves.toBeDefined()
  })
})
