import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Conversation, Discussion, DiscussionPost, type MobileAccess } from '@antumi/protocol'
import type { RpcHandlers } from '../../core/src/rpc-server'
import { Rejection } from '../../core/src/rejection'
import { until } from '../../core/src/fake-connection'
import type { ChatImage } from '../entry/src/main/ets/model/chat'
import { Session, type SessionStore } from '../entry/src/main/ets/session/session'
import { HELLO, dropSockets, nodeSocket, random, startComputer, type TestComputer } from './fixture'
import { useResourceWords } from './words'

// Group chats over the real gateway: read as the phone connects, kept by what the computer tells,
// and what the user says in one, sent until the computer has it once.

const member = (name: string) => ({ id: crypto.randomUUID(), agent: 'claude', name, role: '', model: null, effort: null, conversationId: crypto.randomUUID(), status: 'idle' })
function group(changes: Record<string, unknown> = {}): Discussion {
  const members = [member('Ann'), member('Bo')]
  return Discussion.parse({
    id: crypto.randomUUID(), title: 'Talk', topic: 'Which one?', projectPaths: [], members, chairId: members[0]!.id, maxRounds: 3, anonymous: false,
    state: 'paused', step: 'round', round: 1, lastRound: 3, pinnedAt: null, createdAt: 1, updatedAt: 1, ...changes
  })
}
const post = (discussion: Discussion, sequence: number, text: string, changes: Record<string, unknown> = {}): DiscussionPost => DiscussionPost.parse({
  id: crypto.randomUUID(), discussionId: discussion.id, sequence, round: 1, memberId: null, kind: 'user', text, mentions: [], state: 'done', error: null,
  createdAt: sequence, updatedAt: sequence, ...changes
})

class Store implements SessionStore {
  readonly held = new Map<string, string>()
  readSecret(name: string) { return this.held.get(`secret:${name}`) ?? null }
  writeSecret(name: string, value: string) { this.held.set(`secret:${name}`, value) }
  read(name: string) { return this.held.get(name) ?? null }
  write(name: string, value: string) { this.held.set(name, value) }
  readFile(name: string) { return this.held.get(`file:${name}`) ?? null }
  writeFile(name: string, value: string) { this.held.set(`file:${name}`, value) }
  deleteFile(name: string) { this.held.delete(`file:${name}`) }
}

describe('group chats over the link', () => {
  beforeAll(() => useResourceWords())

  let computer: TestComputer
  let list: Discussion[]
  let posts: DiscussionPost[]
  let conversations: Conversation[]
  let calls: { method: string; params: Record<string, unknown> }[]
  let answers: Partial<RpcHandlers>
  let sessions: Session[]
  const asked = (method: string) => calls.filter((call) => call.method === method).map((call) => call.params)
  const tell = (method: 'discussions.changed' | 'discussions.deleted' | 'discussions.posts', params: Record<string, unknown>) => {
    if (method === 'discussions.changed') computer.server.broadcast(method, { discussion: Discussion.parse(params['discussion']) })
    else if (method === 'discussions.deleted') computer.server.broadcast(method, { id: String(params['id']) })
    else computer.server.broadcast(method, { discussionId: String(params['discussionId']), posts: DiscussionPost.array().parse(params['posts']) })
  }

  async function start(features: string[]): Promise<void> {
    computer = await startComputer({
      'conversations.list': () => conversations,
      'discussions.list': (params, connection) => { calls.push({ method: 'discussions.list', params }); return answers['discussions.list']?.(params, connection) ?? list },
      'discussions.posts': (params, connection) => { calls.push({ method: 'discussions.posts', params }); return answers['discussions.posts']?.(params, connection) ?? posts },
      'discussions.post': (params, connection) => { calls.push({ method: 'discussions.post', params }); if (answers['discussions.post']) return answers['discussions.post'](params, connection); throw new Rejection('not-in-test') },
      'discussions.control': (params, connection) => { calls.push({ method: 'discussions.control', params }); if (answers['discussions.control']) return answers['discussions.control'](params, connection); throw new Rejection('not-in-test') },
      'discussions.delete': (params) => { calls.push({ method: 'discussions.delete', params }); return { ok: true } },
      'discussions.readText': (params, connection) => { calls.push({ method: 'discussions.readText', params }); if (answers['discussions.readText']) return answers['discussions.readText'](params, connection); throw new Rejection('not-in-test') }
    }, null, features)
  }

  beforeEach(async () => {
    list = []
    posts = []
    conversations = []
    calls = []
    answers = {}
    sessions = []
    await start(['mobile-discussions', 'waiting-members'])
  })
  afterEach(async () => {
    sessions.forEach((each) => each.close())
    await computer.close()
  })

  function boot(store: Store): Session {
    const made = new Session({ socket: nodeSocket, random, store, hello: HELLO, now: () => Date.now() })
    sessions.push(made)
    made.boot()
    return made
  }

  async function phone(access: MobileAccess = 'operate', store = new Store()): Promise<Session> {
    const made = boot(store)
    const pairing = await computer.mobile.beginPairing()
    const paired = made.pair(pairing.uri, () => {})
    await until(() => computer.mobile.status().pairing?.request ?? undefined)
    computer.mobile.confirmPairing(pairing.id, access)
    expect(await paired).toBeNull()
    await until(() => (made.status === 'online' ? true : undefined))
    return made
  }

  // A phone with one group open and its posts in.
  async function opened(access: MobileAccess = 'operate') {
    const discussion = group()
    list = [discussion]
    posts = [post(discussion, 1, 'hello')]
    const made = await phone(access)
    const { discussions } = made
    await until(() => (discussions.groups.has(discussion.id) ? true : undefined))
    discussions.open(discussion.id)
    await until(() => (discussions.settled(discussion.id) ? true : undefined))
    return { made, discussions, discussion, texts: () => discussions.posts.get(discussion.id)?.map((each) => each.text), sent: () => discussions.deliveriesOf(discussion.id) }
  }

  it('lists them, follows what is told, and shows them again offline', async () => {
    const first = group(), second = group()
    list = [first]
    const store = new Store()
    const made = await phone('operate', store)
    const { discussions } = made
    await until(() => (discussions.listed ? true : undefined))
    expect([...discussions.groups.keys()]).toEqual([first.id])
    tell('discussions.changed', { discussion: second })
    tell('discussions.changed', { discussion: { ...first, title: 'Renamed', updatedAt: 2 } })
    await until(() => (discussions.groups.get(first.id)?.title === 'Renamed' && discussions.groups.has(second.id) ? true : undefined))
    tell('discussions.deleted', { id: second.id })
    await until(() => (discussions.groups.has(second.id) ? undefined : true))
    await until(() => ([...store.held].some(([name, value]) => name.startsWith('file:') && value.includes('Renamed')) ? true : undefined))
    made.close()
    await computer.server.close()
    const again = boot(store)
    expect(again.discussions.groups.get(first.id)?.title).toBe('Renamed')
    // From the cache, a group missing is not yet one deleted.
    expect(again.discussions.listed).toBe(false)
  })

  it('takes what is told while the list is read over the answer', async () => {
    const changed = group(), deleted = group(), added = group()
    let answer = (_list: Discussion[]) => {}
    answers['discussions.list'] = () => new Promise((resolve) => { answer = resolve })
    // Pairing is over only once the list is in.
    const pairing = phone()
    await until(() => (asked('discussions.list').length === 1 ? true : undefined))
    const { discussions } = sessions[0]!
    tell('discussions.changed', { discussion: { ...changed, title: 'Newer', updatedAt: 9 } })
    tell('discussions.changed', { discussion: added })
    tell('discussions.deleted', { id: deleted.id })
    await until(() => (discussions.groups.has(added.id) ? true : undefined))
    answer([changed, deleted])
    await pairing
    expect(discussions.listed).toBe(true)
    expect([...discussions.groups.keys()].sort()).toEqual([changed.id, added.id].sort())
    expect(discussions.groups.get(changed.id)?.title).toBe('Newer')
  })

  it('asks an older computer for none, and lists its members themselves', async () => {
    await computer.close()
    await start(['waiting-members'])
    const discussion = group()
    list = [discussion]
    conversations = [Conversation.parse({
      id: discussion.members[0]!.conversationId, discussionId: discussion.id, title: 'Ann', titleLocked: false, agent: 'claude', workspacePath: '/w', projectPaths: ['/w'],
      managedWorkspace: false, sessionId: 's', createdAt: 1, updatedAt: 1,
      chat: { turn: 'awaiting', request: { requestId: 'r', kind: 'approval', tool: 'Bash', title: 'ls', decisions: ['allow', 'deny'], open: 1 } }
    })]
    const made = await phone()
    await until(() => (made.waiting().length === 1 ? true : undefined))
    expect(asked('discussions.list')).toEqual([])
    expect(made.groupOf(discussion.members[0]!.conversationId)).toBeNull()
  })

  it('takes a member that waits to its group, and stops counting it once the group is put away', async () => {
    const discussion = group()
    list = [discussion]
    const id = discussion.members[1]!.conversationId
    conversations = [Conversation.parse({
      id, discussionId: discussion.id, title: 'Bo', titleLocked: false, agent: 'claude', workspacePath: '/w', projectPaths: ['/w'], managedWorkspace: false, sessionId: 's', createdAt: 1, updatedAt: 1,
      chat: { turn: 'awaiting', request: { requestId: 'r', kind: 'approval', tool: 'Bash', title: 'ls', decisions: ['allow', 'deny'], open: 1 } }
    })]
    const made = await phone()
    await until(() => (made.discussions.listed && made.waiting().length === 1 ? true : undefined))
    expect(made.groupOf(id)?.id).toBe(discussion.id)
    tell('discussions.changed', { discussion: { ...discussion, archivedAt: 5, updatedAt: 5 } })
    await until(() => (made.waiting().length === 0 ? true : undefined))
  })

  it('follows the posts of an open group alone, and reads them again after a dropped link', async () => {
    const { discussions, discussion, texts } = await opened()
    const other = group()
    tell('discussions.posts', { discussionId: other.id, posts: [post(other, 5, 'late')] })
    const pending = post(discussion, 2, '', { memberId: discussion.members[0]!.id, kind: 'opening', state: 'pending' })
    tell('discussions.posts', { discussionId: discussion.id, posts: [pending] })
    tell('discussions.posts', { discussionId: discussion.id, posts: [{ ...pending, text: 'two', state: 'done', updatedAt: 9 }] })
    await until(() => (texts()?.[1] === 'two' ? true : undefined))
    expect(discussions.posts.has(other.id)).toBe(false)
    posts = [...posts, post(discussion, 3, 'missed')]
    dropSockets()
    await until(() => (discussions.settled(discussion.id) ? undefined : true))
    await until(() => (discussions.settled(discussion.id) && texts()?.length === 3 ? true : undefined))
    expect(texts()).toEqual(['hello', 'two', 'missed'])
  })

  it('shows what is said at once, in order, until its own post is in', async () => {
    const { discussions, discussion, texts, sent } = await opened()
    const given: ((value: DiscussionPost) => void)[] = []
    answers['discussions.post'] = () => new Promise((resolve) => { given.push(resolve) })
    const image: ChatImage = { id: `${'a'.repeat(64)}.png`, width: 1, height: 1 }
    expect(discussions.post(discussion.id, 'hello', [image], [discussion.members[1]!.id])).toBe(true)
    expect(discussions.post(discussion.id, 'two', [], [])).toBe(true)
    expect(sent()).toMatchObject([{ text: 'hello', phase: 'sending' }, { text: 'two', phase: 'sending' }])
    await until(() => (asked('discussions.post').length === 1 ? true : undefined))
    const ref = sent()[0]!.ref
    expect(asked('discussions.post')[0]).toEqual({ id: discussion.id, ref, text: 'hello', images: [image.id], mentions: [discussion.members[1]!.id] })
    const own = post(discussion, 2, 'hello', { ref })
    tell('discussions.posts', { discussionId: discussion.id, posts: [own] })
    await until(() => (sent().length === 1 ? true : undefined))
    given[0]!(own)
    await until(() => (asked('discussions.post').length === 2 ? true : undefined))
    given[1]!(post(discussion, 3, 'two', { ref: sent()[0]!.ref }))
    await until(() => (sent().length === 0 ? true : undefined))
    expect(texts()).toEqual(['hello', 'hello', 'two'])
  })

  it('keeps one refused for the composer to take back', async () => {
    const { discussions, discussion, sent } = await opened()
    answers['discussions.post'] = () => { throw new Rejection('discussion-member-busy') }
    discussions.post(discussion.id, 'later', [], [])
    await until(() => (sent()[0]?.phase === 'failed' ? true : undefined))
    expect(sent()).toMatchObject([{ uncertain: false, error: '成员还在发言，等说完再试' }])
    expect(discussions.takeBack(discussion.id, sent()[0]!.ref)?.text).toBe('later')
    expect(sent()).toEqual([])
  })

  it('sends one again under the same ref after a dropped link, and finds one that did arrive', async () => {
    const { discussions, discussion, texts, sent } = await opened()
    answers['discussions.post'] = () => new Promise(() => {})
    discussions.post(discussion.id, 'again', [], [])
    await until(() => (asked('discussions.post').length === 1 ? true : undefined))
    dropSockets()
    await until(() => (sent()[0]?.phase === 'failed' ? true : undefined))
    expect(sent()[0]!.uncertain).toBe(true)
    const { ref } = sent()[0]!
    await until(() => (discussions.settled(discussion.id) ? true : undefined))
    answers['discussions.post'] = () => post(discussion, 2, 'again', { ref })
    discussions.retry(discussion.id, ref)
    await until(() => (sent().length === 0 ? true : undefined))
    expect(asked('discussions.post').map((params) => params['ref'])).toEqual([ref, ref])
    expect(texts()).toEqual(['hello', 'again'])

    answers['discussions.post'] = () => new Promise(() => {})
    discussions.post(discussion.id, 'made it', [], [])
    await until(() => (asked('discussions.post').length === 3 ? true : undefined))
    posts = [...posts, post(discussion, 3, 'made it', { ref: sent()[0]!.ref })]
    dropSockets()
    await until(() => (sent().length === 0 && texts()?.includes('made it') ? true : undefined))
  })

  it('shows an answer unless something newer was told', async () => {
    const { discussions, discussion } = await opened()
    let answer = (_discussion: Discussion) => {}
    answers['discussions.control'] = () => new Promise((resolve) => { answer = resolve })
    const resuming = discussions.control(discussion.id, 'resume')
    await until(() => (asked('discussions.control').length === 1 ? true : undefined))
    tell('discussions.changed', { discussion: { ...discussion, state: 'done', updatedAt: 9 } })
    await until(() => (discussions.groups.get(discussion.id)?.state === 'done' ? true : undefined))
    answer({ ...discussion, state: 'running', updatedAt: 6 })
    expect(await resuming).toBe(true)
    expect(discussions.groups.get(discussion.id)?.state).toBe('done')
  })

  it('drops one deleted with its posts, though a message to it is still out', async () => {
    const { discussions, discussion } = await opened()
    let answer = (_post: DiscussionPost) => {}
    answers['discussions.post'] = () => new Promise((resolve) => { answer = resolve })
    discussions.post(discussion.id, 'last words', [], [])
    await until(() => (asked('discussions.post').length === 1 ? true : undefined))
    expect(await discussions.remove(discussion.id)).toBe(true)
    answer(post(discussion, 2, 'last words'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect([discussions.groups.size, discussions.posts.size, discussions.deliveries.size]).toEqual([0, 0, 0])
  })

  it('changes nothing from a phone that only views', async () => {
    const { made, discussions, discussion } = await opened('view')
    expect(await discussions.control(discussion.id, 'resume')).toBe(false)
    expect(await discussions.remove(discussion.id)).toBe(false)
    expect(made.notice).toContain('这部手机只能查看')
    expect([...asked('discussions.control'), ...asked('discussions.delete')]).toEqual([])
    expect(discussions.groups.has(discussion.id)).toBe(true)
  })

  it('reads a text file piece by piece, and only the beginning of a long one', async () => {
    const { discussions, discussion } = await opened()
    const file = `${'a'.repeat(64)}.discussion-text`
    for (const [text, cut] of [['字'.repeat(30_000), false], [`x${'字'.repeat(100_000)}`, true]] satisfies [string, boolean][]) {
      const content = Buffer.from(text)
      answers['discussions.readText'] = ({ offset = 0, length = 0 }) => ({ data: content.subarray(offset, offset + length).toString('base64') })
      const read = await discussions.readText(discussion.id, posts[0]!.id, file)
      expect(read?.cut).toBe(cut)
      expect(text.startsWith(read!.text)).toBe(true)
      if (!cut) expect(read!.text).toBe(text)
    }
    answers['discussions.readText'] = () => { throw new Rejection('not-found') }
    expect(await discussions.readText(discussion.id, posts[0]!.id, file)).toBeNull()
  })
})
