import { describe, expect, it } from 'vitest'
import { Conversation, Discussion, type ConversationRequest } from '@antumi/protocol'
import { discussionLine, discussionProgress, discussionRequests, discussionStatus } from './discussion-progress'
import { filterDiscussions, groupOfMember, inKnownGroup, listedDiscussions, listEntries, listSections, requestsCovered } from './discussion-rows'
import { listedProjects } from './conversation-projects'
import { t } from './i18n'
import { waitingConversations } from './waiting-items'

const approval: ConversationRequest = { requestId: 'r1', kind: 'approval', tool: 'Bash', title: 'npm ls react', decisions: ['allow', 'deny'], open: 1 }
const question: ConversationRequest = { ...approval, kind: 'question', tool: null, title: 'Which one?', decisions: [] }

const member = (name: string, changes: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(), agent: 'claude', name, role: '', model: null, effort: null, conversationId: crypto.randomUUID(), status: 'idle', ...changes
})

function group(changes: Record<string, unknown> = {}, members = [member('Ann'), member('Bo'), member('Cy')]): Discussion {
  return Discussion.parse({
    id: crypto.randomUUID(), title: 'State library', topic: 'Should we switch?', projectPaths: ['/work/todo-web'], members, chairId: members[0]!.id,
    maxRounds: 3, anonymous: false, state: 'paused', step: 'round', round: 1, lastRound: 3, pinnedAt: null, createdAt: 1, updatedAt: 1, ...changes
  })
}

const chat = (changes: Record<string, unknown> = {}) => Conversation.parse({
  id: crypto.randomUUID(), title: 'Chat', titleLocked: false, agent: 'codex', workspacePath: '/work/app', projectPaths: ['/work/app'],
  managedWorkspace: false, sessionId: 's1', createdAt: 1, updatedAt: 1, ...changes
})

// A member's own conversation, waiting on the user.
const waitsIn = (discussion: Discussion, seat: number, request = approval, updatedAt = 1) =>
  chat({ id: discussion.members[seat]!.conversationId, discussionId: discussion.id, chat: { turn: 'awaiting', request }, updatedAt })

const byId = <T extends { id: string }>(...list: T[]): Record<string, T> => Object.fromEntries(list.map((each) => [each.id, each]))

describe('group chats in the list', () => {
  it('sorts them among the conversations by what they wait on, pin and work', () => {
    const waits = group({ updatedAt: 1 })
    const asks = waitsIn(waits, 1, approval, 9)
    const plainWaiting = chat({ chat: { turn: 'awaiting', request: approval }, updatedAt: 5 })
    const pinned = group({ pinnedAt: 3 })
    const running = group({ state: 'running' })
    const plainRunning = chat({ chat: { turn: 'running' }, updatedAt: 4 })
    const done = group({ state: 'done', updatedAt: 3 })
    const said = group({ format: 'free', updatedAt: 1, lastPost: { memberId: null, text: 'hi', createdAt: 8 } })
    const plain = chat({ updatedAt: 6 })
    const sections = listSections(listEntries([plainWaiting, plainRunning, plain], [waits, pinned, running, done, said], byId(asks)))
    expect(sections.waiting.map((each) => each.id)).toEqual([waits.id, plainWaiting.id])
    expect(sections.pinned.map((each) => each.id)).toEqual([pinned.id])
    expect(sections.running.map((each) => each.id)).toEqual([plainRunning.id, running.id])
    // What was last said counts, the group itself not changing for it.
    expect(sections.recent.map((each) => each.id)).toEqual([said.id, plain.id, done.id])
  })

  it('stands for its members, each still counted, and covers every request with one row', () => {
    const discussion = group({ state: 'running' })
    const first = waitsIn(discussion, 0), second = waitsIn(discussion, 2, question)
    const held = byId(first, second)
    const discussions = byId(discussion)
    expect(inKnownGroup(first, discussions)).toBe(true)
    expect(waitingConversations(held, {}, discussions)).toHaveLength(2)
    const { waiting } = listSections(listEntries([], [discussion], held))
    expect(waiting).toHaveLength(1)
    expect(requestsCovered(waiting)).toBe(2)
  })

  it('leaves the members listed where the computer tells of no group', () => {
    const discussion = group()
    const asks = waitsIn(discussion, 0)
    expect(inKnownGroup(asks, {})).toBe(false)
    expect(waitingConversations(byId(asks), {}, {})).toEqual([asks])
  })

  it('drops an archived group and what its members ask', () => {
    const discussion = group({ archivedAt: 5 })
    expect(listedDiscussions(byId(discussion))).toEqual([])
    expect(waitingConversations(byId(waitsIn(discussion, 0)), {}, byId(discussion))).toEqual([])
  })

  it('waits on nobody for a member that has left', () => {
    const left = member('Dee')
    const discussion = group({ formerMembers: [left] })
    const asks = chat({ id: left.conversationId, discussionId: discussion.id, chat: { turn: 'awaiting', request: approval } })
    expect(waitingConversations(byId(asks), {}, byId(discussion))).toEqual([])
    expect(groupOfMember(byId(discussion), left.conversationId)).toBe(discussion.id)
    expect(groupOfMember(byId(discussion), crypto.randomUUID())).toBeNull()
  })

  it('narrows by its first project and by title, topic or project', () => {
    const web = group()
    const notes = group({ title: 'Release', topic: 'What next', projectPaths: ['/work/notes-app', '/work/todo-web'] })
    const none = group({ title: 'Plain', topic: 'Talk', projectPaths: [] })
    const all = [web, notes, none]
    const ids = (project: string | null, query = '') => filterDiscussions(all, { project, query }).map((each) => each.id)
    expect(ids('/work/todo-web')).toEqual([web.id])
    expect(ids(null, 'SWITCH')).toEqual([web.id])
    expect(ids(null, 'todo-web')).toEqual([web.id, notes.id])
    expect(ids(null, 'release')).toEqual([notes.id])
    expect(listedProjects([], {}, 'en', all)).toEqual(['/work/notes-app', '/work/todo-web'])
  })
})

describe('a group chat row', () => {
  const lineOf = (discussion: Discussion, asking?: Conversation) => {
    const status = discussionStatus(discussion, asking ? 1 : 0)
    return discussionLine(discussion, asking ? { conversation: asking, text: asking.chat?.request?.title ?? '' } : null, status)
  }

  it('says who asks what', () => {
    const discussion = group({ state: 'running' })
    expect(lineOf(discussion, waitsIn(discussion, 1))).toEqual({ word: t('needsApproval'), text: t('groupMemberSaid', { name: 'Bo', text: 'npm ls react' }) })
    expect(lineOf(discussion, waitsIn(discussion, 1, question)).word).toBe(t('asksYou'))
  })

  it('names the member told as waiting before its conversation is', () => {
    const discussion = group({ state: 'running' }, [member('Ann', { status: 'awaiting' }), member('Bo')])
    expect(discussionStatus(discussion, 0)).toBe('waiting')
    expect(lineOf(discussion)).toEqual({ word: t('needsApproval'), text: 'Ann' })
  })

  it('says how far it is and who speaks', () => {
    const discussion = group({ state: 'running', round: 2 }, [member('Ann', { status: 'working' }), member('Bo', { status: 'working' }), member('Cy')])
    expect(lineOf(discussion)).toEqual({
      word: t('discussing'), text: `${t('discussionRoundOf', { round: 2, total: 3 })} · ${t('speakingNames', { names: ['Ann', 'Bo'].join(t('nameSeparator')) })}`
    })
  })

  it('falls back to what was last said', () => {
    const ann = member('Ann'), bo = member('Bo'), gone = member('Gus')
    const last = (memberId: string | null) => ({ lastPost: { memberId, text: 'Keep it', createdAt: 2 }, formerMembers: [gone] })
    expect(lineOf(group({ state: 'done', ...last(ann.id) }, [ann, bo]))).toEqual({ word: t('discussionSummarized'), text: 'Keep it' })
    expect(lineOf(group({ ...last(null) }, [ann, bo]))).toEqual({ word: t('discussionPaused'), text: t('groupMemberSaid', { name: t('you'), text: 'Keep it' }) })
    expect(lineOf(group({ format: 'free', ...last(gone.id) }, [ann, bo]))).toEqual({ word: null, text: t('groupMemberSaid', { name: 'Gus', text: 'Keep it' }) })
    expect(lineOf(group({ format: 'free' }))).toEqual({ word: null, text: t('freeIdle') })
  })

  it('takes the requests in the order the members sit', () => {
    const discussion = group()
    const third = waitsIn(discussion, 2), first = waitsIn(discussion, 0)
    expect(discussionRequests(discussion, byId(third, first, waitsIn(group(), 0)))).toEqual([first, third])
  })
})

describe('how far a group chat is', () => {
  it('reads by its format', () => {
    const progress = (changes: Record<string, unknown>) => discussionProgress(group({ state: 'running', ...changes }))
    expect(progress({ round: 0 })).toBe(t('discussionPreparing'))
    expect(progress({ round: 5, lastRound: 6, topicStart: 3 })).toBe(t('discussionRoundOf', { round: 2, total: 3 }))
    expect(progress({ step: 'summary' })).toBe(t('discussionSummary'))
    expect(progress({ state: 'pausing' })).toBe(`${t('discussionRoundOf', { round: 1, total: 3 })} · ${t('discussionPausing')}`)
    expect(progress({ state: 'paused' })).toBe(`${t('discussionRoundOf', { round: 1, total: 3 })} · ${t('discussionPaused')}`)
    expect(progress({ state: 'done' })).toBe(t('discussionSummarized'))
    expect(progress({ format: 'review', round: 1 })).toBe(t('reviewDrafting'))
    expect(progress({ format: 'review', round: 4 })).toBe(t('reviewReviewing', { version: 2 }))
    expect(progress({ format: 'review', round: 3 })).toBe(t('reviewRevising', { version: 2 }))
    expect(progress({ format: 'review', state: 'done' })).toBe(t('reviewDone'))
    expect(progress({ format: 'research', round: 2 })).toBe(t('researchResearching'))
    expect(progress({ format: 'research', state: 'done' })).toBe(t('researchDone'))
    expect(progress({ format: 'free' })).toBe(t('freeAnswering'))
    expect(progress({ format: 'free', state: 'paused' })).toBe(t('freeIdle'))
  })
})
