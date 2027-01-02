import { describe, expect, it } from 'vitest'
import { Task, type ManagedWorktree, type AgentTemp } from '@antumi/protocol'
import { externalPicked, formatBytes, sizeText, summarySize, groupWorktrees, pickedAtFirst, worktreeRows, worktreeState, worktreeSummary } from './worktree-groups'

const worktree = (name: string, overrides: Partial<ManagedWorktree> = {}): ManagedWorktree => ({
  path: `/antumi/worktrees/${name}/app`, repo: '/code/app', branch: `antumi/${name}`, taskId: null, planning: false,
  changes: 0, unmerged: null, alone: false, inUse: false, locked: false, touchedAt: 0, size: null, ...overrides
})
const task = (id: string, status: Task['status']) =>
  Task.parse({ id, title: id, details: '', status, repos: [], dependsOn: [], agent: null, sessionId: null, createdAt: 0, updatedAt: 0 })

describe('worktree groups', () => {
  const tasks = { done: task('done', 'done'), gone: task('gone', 'abandoned'), review: task('review', 'review'), dirty: task('dirty', 'done') }
  const rows = worktreeRows([
    worktree('done', { taskId: 'done', touchedAt: 5, size: 2048 }),
    worktree('gone', { taskId: 'gone', touchedAt: 1, size: 1024 }),
    worktree('orphan'),
    worktree('review', { taskId: 'review' }),
    worktree('dirty', { taskId: 'dirty', changes: 2 }),
    worktree('open', { taskId: 'done', inUse: true, touchedAt: 9 })
  ], tasks)

  it('counts an external-only active task as blocked in both summaries', () => {
    const external = [worktree('review', { taskId: 'review', place: 'storage', size: 12 })]
    const rows = worktreeRows(external, tasks)
    expect(rows[0]?.blocker).toBe('task-active')
    expect(worktreeSummary(rows)).toMatchObject({ count: 1, cleanable: 0, bytes: 12 })
  })

  it('sorts worktrees by what can be done about them, the oldest first', () => {
    expect(groupWorktrees(rows).map((group) => [group.id, group.rows.map((row) => row.worktree.branch)])).toEqual([
      ['cleanable', ['antumi/gone', 'antumi/done']],
      ['orphaned', ['antumi/orphan']],
      ['attention', ['antumi/dirty', 'antumi/open']],
      ['active', ['antumi/review']]
    ])
  })

  it('sums what is known, counting a deleted task\'s clean worktree as one to clean', () => {
    expect(worktreeSummary(rows)).toEqual({ count: 6, bytes: 3072, counting: true, cleanable: 3 })
    expect([-1, 0, 900, 5 * 1024 ** 2, 3.24 * 1024 ** 3].map(formatBytes)).toEqual(['0 KB', '0 KB', '1 KB', '5 MB', '3.2 GB'])
  })

  it('includes external and temp entries without adding the same nested bytes twice', () => {
    const temps: AgentTemp[] = [{ path: 'C:\\test', id: 'temp', agent: null, owner: null, sessionId: null, createdAt: 0, endedAt: null, blocker: 'history', size: 4096 }]
    const outside = worktreeRows([
      worktree('other', { path: 'C:\\test\\other', place: 'elsewhere', size: 1024 }),
      worktree('blocked', { place: 'temp', protected: 'worktree-ignored', size: null, counting: false })
    ], {})
    expect(worktreeSummary(outside, temps)).toEqual({ count: 3, bytes: 4096, cleanable: 1, counting: false, unknown: true })
    expect(outside.some(pickedAtFirst)).toBe(false)
    expect(worktreeSummary(outside, temps.map((item) => ({ ...item, size: null, counting: false }))).bytes).toBe(1024)
    expect(summarySize(worktreeSummary(outside.slice(1)))).toBe('未知')
    expect(summarySize(worktreeSummary(worktreeRows([worktree('busy')], {})))).toBe('统计中')
    expect(summarySize(worktreeSummary([]))).toBe('0 KB')
  })

  it('distinguishes counted nested repositories from skipped entries in rows and totals', () => {
    const child = worktree('checkout', { path: '/P/W', size: 24576 })
    const parent: AgentTemp = { path: '/P', id: 'p', agent: null, owner: null, sessionId: null, createdAt: 0,
      endedAt: null, blocker: 'history', size: child.size, measurementUnsafe: true, measurementIncomplete: false }
    const total = (item: AgentTemp) => worktreeSummary(worktreeRows([child], {}), [item])
    expect(total(parent).bytes).toBe(24576)
    expect(summarySize(total(parent))).toBe('24 KB')
    expect(sizeText(parent)).toBe('24 KB')
    for (const measurementIncomplete of [true, undefined]) {
      const skipped = { ...parent, measurementIncomplete }
      expect(total(skipped)).toMatchObject({ bytes: 24576, lowerBound: true })
      expect(summarySize(total(skipped))).toBe('≥24 KB')
      expect(sizeText(skipped)).toBe('≥24 KB')
    }
    expect(summarySize(total({ ...parent, size: null, counting: false, measurementDeferred: true }))).toBe('≥24 KB')
  })

  it('deduplicates shared files across pages, nested roots and registry entries', () => {
    const first = worktree('a', { size: 10, sharedBytes: 30, sharedLinks: [['1:2', 30]] })
    const second = worktree('b', { size: 0, place: 'elsewhere', sharedBytes: 30, sharedLinks: [['1:2', 30]] })
    const temp: AgentTemp = { path: '/tmp', id: 'temp', agent: null, owner: null, sessionId: null,
      createdAt: 0, endedAt: null, blocker: 'history', size: 5, sharedBytes: 40, sharedLinks: [['1:2', 30], ['1:3', 10]] }
    expect(worktreeSummary(worktreeRows([first], {}))).toMatchObject({ bytes: 40, sharedBytes: 30 })
    const loaded = worktreeRows([first, second, { ...second, path: '/tmp/nested', size: 300 }], {})
    expect(worktreeSummary(loaded, [temp])).toMatchObject({ bytes: 55, sharedBytes: 40 })
    const limited = worktreeSummary(loaded, [{ ...temp, sharedBytes: 90 }])
    expect(limited).toMatchObject({ bytes: 105, sharedBytes: 90, lowerBound: true })
    expect(summarySize(limited)).toMatch(/^≥/)
  })

  it('separates a deferred check from a known unsafe folder', () => {
    const rows = worktreeRows([
      worktree('skipped', { measurementDeferred: true, counting: false }),
      worktree('unsafe', { measurementUnsafe: true, counting: false })
    ], {})
    expect(rows.map((row) => row.blocker)).toEqual(['worktree-unmeasured', 'worktree-unsafe'])
    expect(rows.map(pickedAtFirst)).toEqual([false, false])
    expect(worktreeState(rows[0]!).text).toBe('已达本次检查上限')
    const unknown = worktreeRows([worktree('unknown', { size: null, counting: false })], {})
    expect(summarySize(worktreeSummary(unknown))).toBe('未知')
    expect(unknown[0]?.blocker).toBeNull()
  })

  it('puts the actual cleanup blocker before other warnings', () => {
    const blocked = worktreeRows([worktree('review', { taskId: 'review', changes: 3 })], tasks)
    expect(blocked.map(worktreeState)).toEqual([{ text: '任务还没完成或取消 · 3 个文件没提交', warn: true }])
    const dirty = worktreeRows([worktree('dirty', { taskId: 'dirty', changes: 3 })], tasks)
    expect(dirty.map(worktreeState)).toEqual([{ text: '3 个文件没提交', warn: true }])
  })

  it('says why a worktree is kept, or how its commits stand', () => {
    const state = (worktree: ManagedWorktree) => worktreeState({ worktree, blocker: null })
    const unmerged = { count: 2, into: 'origin/main', matchingCommit: '123456789abcdef' }
    expect(state(worktree('x', { unmerged }))).toEqual({ text: '内容与 origin/main 的 12345678 一致', warn: false })
    expect(state(worktree('x', { unmerged, changes: 1 })).warn).toBe(true)
    expect(state(worktree('x', { changes: 3 }))).toEqual({ text: '3 个文件没提交', warn: true })
    expect(state(worktree('x', { alone: true })).text).toBe('有只在这里的提交')
    expect(state(worktree('x', { inUse: true }))).toEqual({ text: 'Agent 还开着', warn: true })
    expect(state(worktree('x', { changes: null, repo: null })).text).toBe('找不到它所属的仓库')
    expect(state(worktree('x', { unmerged: { count: 2, into: 'origin/main' } }))).toEqual({ text: '2 个提交不在 origin/main 的历史中', warn: false })
    expect(state(worktree('x', { unmerged: { count: 0, into: 'origin/main' } })).text).toBe('已合进 origin/main')
    expect(state(worktree('x', { planning: true, branch: null })).text).toBe('规划用的只读副本')
  })

  it('keeps a conversation\'s worktree among the active ones while the conversation is there', () => {
    const held = worktreeRows([worktree('chat', { conversationId: 'c', changes: 2 })], {})
    expect(held[0]).toMatchObject({ task: null, conversation: null, blocker: 'conversation-open' })
    expect(groupWorktrees(held).map((group) => group.id)).toEqual(['active'])
    expect(worktreeSummary(held).cleanable).toBe(0)
  })

  it('counts an archived conversation\'s clean worktree as one to clean, not as left behind', () => {
    const archived = worktreeRows([
      worktree('done', { conversationId: 'a', conversationArchived: true }),
      worktree('dirty', { conversationId: 'b', conversationArchived: true, changes: 1 })
    ], {})
    expect(groupWorktrees(archived).map((group) => [group.id, group.rows.map((row) => row.worktree.branch)])).toEqual([
      ['cleanable', ['antumi/done']],
      ['attention', ['antumi/dirty']]
    ])
  })

  it('keeps what Antumi did not lay out in groups by place, never picked until the user does', () => {
    const now = 100 * 24 * 60 * 60 * 1000
    const outside = worktreeRows([
      worktree('done', { taskId: 'done' }),
      worktree('temp', { place: 'temp', touchedAt: now - 1000 }),
      worktree('agent', { place: 'agent', locked: true }),
      worktree('beside', { place: 'elsewhere' })
    ], tasks)
    expect(groupWorktrees(outside).map((group) => [group.id, group.rows.length])).toEqual([['cleanable', 1], ['elsewhere', 1], ['agent', 1], ['temp', 1]])
    expect(outside.filter(pickedAtFirst).map((row) => row.worktree.branch)).toEqual(['antumi/done'])
    expect(externalPicked(outside.filter((row) => row.blocker === null), now)).toEqual({ count: 2, recent: 1 })
  })

  it('says a worktree with others inside is kept for them', () => {
    const [outer] = worktreeRows([worktree('outer', { nested: 2 })], {})
    expect(outer && worktreeState(outer)).toEqual({ text: '里面还有 2 个 worktree', warn: true })
  })

  it('uses remote Windows path rules for duplicate sources, nested drive paths and UNC shares', () => {
    const items = worktreeRows([
      worktree('a', { path: 'D:\\Root\\', size: 40 }),
      worktree('b', { path: 'd:/ROOT\\a', size: 20, counting: true }),
      worktree('c', { path: '\\\\server\\Share\\Folder', size: 60 }),
      worktree('d', { path: '//SERVER/share/folder\\x', size: 30, inUse: true })
    ], {})
    const temp: AgentTemp = { path: 'd:/root', id: 'a', agent: null, owner: null, sessionId: null, createdAt: 0, endedAt: null, blocker: 'history', size: 40 }
    expect(worktreeSummary(items, [temp])).toEqual({ count: 4, bytes: 100, counting: true, cleanable: 2 })
    expect(worktreeSummary([], [temp])).toMatchObject({ bytes: 40, cleanable: 0 })
    expect(worktreeSummary([], [{ ...temp, counting: false, measurementDeferred: true, partialBytes: 10 }]))
      .toMatchObject({ unfinished: 1, bytes: 0, cleanable: 0, unknown: true })
    expect(pickedAtFirst(items[1]!)).toBe(false)
  })
})
