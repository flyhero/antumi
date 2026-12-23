import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { base64Url, Conversation, Discussion, DiscussionPost, RPC_ERROR, type ConversationRequest } from '@antumi/protocol'
import type { MobileConnection, MobileConnectOptions } from '@antumi/protocol/mobile'
import { toBase64 } from './base64'
import type { NotificationTarget } from './conversation-notifications'

// Group chats over the link: read as it connects, kept by what the computer tells, and what the
// user says in one, sent until the computer has it once.

const notices = vi.hoisted(() => ({
  available: true, show: vi.fn(), showFailure: vi.fn(), showTaskReview: vi.fn(), clear: vi.fn(), take: vi.fn(async (): Promise<NotificationTarget | null> => null),
  listen: () => ({ remove() {} })
}))
const app = vi.hoisted(() => ({ currentState: 'active', addEventListener: () => ({ remove() {} }) }))
const transport = vi.hoisted(() => vi.fn<(options: MobileConnectOptions) => Promise<MobileConnection>>())
vi.mock('react-native', () => ({ AppState: app, Platform: { OS: 'android' }, Appearance: { setColorScheme: vi.fn() } }))
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }))
vi.mock('expo-application', () => ({ nativeApplicationVersion: '0.1' }))
vi.mock('expo-device', () => ({ deviceName: 'Phone' }))
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }))
vi.mock('./android-connection', () => ({
  androidNotices: notices, scheduleLink: () => () => {}, networkNow: async () => null, networkChanges: { available: false, listen: () => ({ remove() {} }) },
  backgroundService: { available: false, start: vi.fn(async () => false), stop: vi.fn(), listen: () => {} },
  computerNotices: { available: false, allowed: async () => false, show: async () => null, recover: async () => null, restore: async () => null, finish: vi.fn(), discard: vi.fn(), clear: vi.fn() }
}))
vi.mock('@antumi/protocol/mobile', async (importOriginal) => ({ ...await importOriginal<typeof import('@antumi/protocol/mobile')>(), connectMobile: transport }))
vi.mock('./ssh', () => ({ sshError: () => null, openSshTunnel: vi.fn(), closeSshTunnel: vi.fn(async () => {}), sshAvailable: false }))
vi.mock('./storage', () => ({
  phoneKey: vi.fn(async () => ({})), loadComputers: vi.fn(async () => []), loadSettings: vi.fn(async () => ({ lock: false, backgroundConnection: false, conversationAlerts: true })),
  readCache: vi.fn(async () => ({ conversations: [], discussions: [], chats: {} })), saveComputers: vi.fn(async () => {}), saveSettings: vi.fn(async () => {}),
  dropCache: vi.fn(), writeCache: vi.fn(async () => {}), readDrafts: vi.fn(async () => ({})), writeDrafts: vi.fn(async () => {}), dropDrafts: vi.fn(),
  computerLabel: (computer: { name: string }) => computer.name
}))

const computer = { key: base64Url.encode(new Uint8Array(32)), name: 'Computer', port: 8000, hosts: ['localhost'], bridges: [], deviceId: 'phone', access: 'operate' as const, pairedAt: 1, lastOnlineAt: null }
const other = { ...computer, key: base64Url.encode(new Uint8Array(32).fill(1)), name: 'Other' }
const approval: ConversationRequest = { requestId: 'r1', kind: 'approval', tool: 'Bash', title: 'npm test', decisions: ['allow', 'deny'], open: 1 }

const member = (name: string) => ({ id: crypto.randomUUID(), agent: 'claude', name, role: '', model: null, effort: null, conversationId: crypto.randomUUID(), status: 'idle' })

function group(changes: Record<string, unknown> = {}): Discussion {
  const members = [member('Ann'), member('Bo')]
  return Discussion.parse({
    id: crypto.randomUUID(), title: 'Talk', topic: 'Which one?', projectPaths: [], members, chairId: members[0]!.id, maxRounds: 3, anonymous: false,
    state: 'paused', step: 'round', round: 1, lastRound: 3, pinnedAt: null, createdAt: 1, updatedAt: 1, ...changes
  })
}

const post = (discussion: Discussion, sequence: number, text: string, changes: Record<string, unknown> = {}): DiscussionPost => DiscussionPost.parse({
  id: crypto.randomUUID(), discussionId: discussion.id, sequence, round: 1, memberId: null, kind: 'user', text, mentions: [], state: 'done', error: null, createdAt: sequence, updatedAt: sequence, ...changes
})

type Answer = (params: Record<string, unknown>) => unknown
class Refused { constructor(readonly code: number, readonly reason: string) {} }

// A computer that answers what it is told to, [] to the rest, and says what the test has it say.
function serve(answers: Record<string, Answer>, { features = ['mobile-discussions', 'waiting-members'], access = 'operate' as 'operate' | 'view' } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  let end = (_reason: string) => {}
  const closed = new Promise<string>((resolve) => { end = resolve })
  const rpc = protocol.createRpcClient((frame) => {
    const { id, method, params } = JSON.parse(frame)
    calls.push({ method, params })
    void (async () => {
      const result = await (answers[method] ?? (() => []))(params)
      rpc.receive(JSON.stringify(result instanceof Refused
        ? { jsonrpc: '2.0', id, error: { code: result.code, message: result.reason, data: { reason: result.reason } } }
        : { jsonrpc: '2.0', id, result }))
    })()
  })
  const connection: MobileConnection = {
    welcome: { type: 'welcome', computer: computer.name, deviceId: 'phone', access, serverVersion: '0.1', features },
    url: 'ws://localhost:8000/', close: vi.fn(), startReceiving: vi.fn(), closed, ...rpc
  }
  transport.mockResolvedValueOnce(connection)
  return {
    calls: (method: string) => calls.filter((call) => call.method === method).map((call) => call.params),
    tell: (method: string, params: unknown) => rpc.receive(JSON.stringify({ jsonrpc: '2.0', method, params })),
    // What is still unanswered fails, as it does when the link goes.
    drop: () => { rpc.failAll(new Error('closed')); end('closed') }
  }
}

// Loaded with the modules under test, which tell a refusal by its class.
let protocol: typeof import('@antumi/protocol')
let session: typeof import('./session')
let discussions: typeof import('./discussions')
let push: typeof import('./push')
let navigation: typeof import('./navigation')
let storage: typeof import('./storage')

const held = () => discussions.useDiscussions.getState()

beforeEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  transport.mockReset()
  protocol = await import('@antumi/protocol')
  session = await import('./session')
  discussions = await import('./discussions')
  push = await import('./push')
  navigation = await import('./navigation')
  storage = await import('./storage')
  await session.boot()
  session.useSession.setState({ computers: [computer, other] })
})
afterEach(async () => { await session.disconnect() })

describe('the list of group chats', () => {
  it('is read on connect, cached, kept by what is told and read whole on a refresh', async () => {
    const first = group(), second = group()
    let list = [first]
    const pc = serve({ 'discussions.list': () => list })
    await session.connect(computer.key)
    expect(Object.keys(held().discussions)).toEqual([first.id])
    pc.tell('discussions.changed', { discussion: second })
    pc.tell('discussions.changed', { discussion: { ...first, title: 'Renamed', updatedAt: 2 } })
    expect(held().discussions[first.id]?.title).toBe('Renamed')
    pc.tell('discussions.deleted', { id: second.id })
    expect(held().discussions[second.id]).toBeUndefined()
    await vi.waitFor(() => expect(storage.writeCache).toHaveBeenLastCalledWith(computer.key, expect.anything(), expect.anything(), expect.anything(), [expect.objectContaining({ title: 'Renamed' })]), { timeout: 5000 })
    list = [second]
    await session.refresh()
    expect(Object.keys(held().discussions)).toEqual([second.id])
  })

  it('takes what is told while it is being read over the answer', async () => {
    const changed = group(), deleted = group(), added = group()
    let answer = (_list: Discussion[]) => {}
    const pc = serve({ 'discussions.list': () => new Promise((resolve) => { answer = resolve }) })
    const connecting = session.connect(computer.key)
    await vi.waitFor(() => expect(pc.calls('discussions.list')).toHaveLength(1))
    pc.tell('discussions.changed', { discussion: { ...changed, title: 'Newer', updatedAt: 9 } })
    pc.tell('discussions.changed', { discussion: added })
    pc.tell('discussions.deleted', { id: deleted.id })
    answer([changed, deleted])
    await connecting
    expect(Object.keys(held().discussions).sort()).toEqual([changed.id, added.id].sort())
    expect(held().discussions[changed.id]?.title).toBe('Newer')
  })

  it('shows from the cache with no link, and never another computer’s', async () => {
    const discussion = group()
    vi.mocked(storage.readCache).mockResolvedValueOnce({ conversations: [], chats: {}, discussions: [discussion] })
    transport.mockRejectedValueOnce(new Error('offline'))
    await session.connect(computer.key)
    expect(session.useSession.getState().status).toBe('offline')
    expect(Object.keys(held().discussions)).toEqual([discussion.id])
    serve({})
    await session.connect(other.key)
    expect(held().discussions).toEqual({})
  })

  it('is neither asked for nor shown on an older computer', async () => {
    vi.mocked(storage.readCache).mockResolvedValueOnce({ conversations: [], chats: {}, discussions: [group()] })
    const pc = serve({}, { features: [] })
    await session.connect(computer.key)
    expect(pc.calls('discussions.list')).toEqual([])
    expect(held().discussions).toEqual({})
    expect(discussions.conversationRoute('c1')).toEqual({ name: 'chat', id: 'c1' })
    expect(session.useSession.getState().notice).toBeNull()
  })
})

describe('the posts of a group chat', () => {
  it('are read when it opens, then follow; those of one not opened are left', async () => {
    const discussion = group(), unopened = group()
    const one = post(discussion, 1, 'one')
    const pc = serve({ 'discussions.list': () => [discussion, unopened], 'discussions.posts': () => [one] })
    await session.connect(computer.key)
    pc.tell('discussions.posts', { discussionId: unopened.id, posts: [post(unopened, 5, 'late')] })
    expect(held().posts).toEqual({})
    expect(await discussions.loadPosts(discussion.id)).toBe(true)
    const first = held().posts[discussion.id]?.[0]
    const pending = post(discussion, 2, '', { memberId: discussion.members[0]!.id, kind: 'opening', state: 'pending' })
    pc.tell('discussions.posts', { discussionId: discussion.id, posts: [pending] })
    pc.tell('discussions.posts', { discussionId: discussion.id, posts: [{ ...pending, text: 'two', state: 'done', updatedAt: 9 }] })
    expect(held().posts[discussion.id]?.map((each) => each.text)).toEqual(['one', 'two'])
    // One already held keeps its identity, so its row is not drawn again.
    expect(first).toEqual(one)
    expect(held().posts[discussion.id]?.[0]).toBe(first)
  })

  it('keep what is told while they are read, and are read again after a reconnect', async () => {
    const discussion = group()
    const one = post(discussion, 1, 'one'), two = post(discussion, 2, 'two'), three = post(discussion, 3, 'three')
    const pc = serve({ 'discussions.list': () => [discussion], 'discussions.posts': () => [one] })
    await session.connect(computer.key)
    await discussions.loadPosts(discussion.id)
    pc.drop()
    await vi.waitFor(() => expect(session.useSession.getState().status).toBe('offline'))
    expect(await discussions.loadPosts(discussion.id)).toBe(false)
    expect(held().posts[discussion.id]).toHaveLength(1)
    let answer = (_posts: DiscussionPost[]) => {}
    const back = serve({ 'discussions.list': () => [discussion], 'discussions.posts': () => new Promise((resolve) => { answer = resolve }) })
    await session.connect(computer.key)
    const reading = discussions.loadPosts(discussion.id)
    await vi.waitFor(() => expect(back.calls('discussions.posts')).toHaveLength(1))
    back.tell('discussions.posts', { discussionId: discussion.id, posts: [three] })
    answer([one, two])
    expect(await reading).toBe(true)
    expect(held().posts[discussion.id]?.map((each) => each.text)).toEqual(['one', 'two', 'three'])
  })
})

describe('speaking in a group chat', () => {
  async function open(answer: Answer, options?: Parameters<typeof serve>[1]) {
    const discussion = group()
    const hello = post(discussion, 1, 'hello')
    const pc = serve({ 'discussions.list': () => [discussion], 'discussions.posts': () => [hello], 'discussions.post': answer }, options)
    await session.connect(computer.key)
    await discussions.loadPosts(discussion.id)
    return { discussion, hello, pc, texts: () => held().posts[discussion.id]?.map((each) => each.text), sent: () => held().deliveries[discussion.id] ?? [] }
  }

  it('shows at once and gives way to its post once, whichever is first', async () => {
    for (const toldFirst of [true, false]) {
      let answer = (_post: unknown) => {}
      const { discussion, pc, texts, sent } = await open(() => new Promise((resolve) => { answer = resolve }))
      const image = { id: 'a'.repeat(64) + '.png', width: 1, height: 1 }
      expect(discussions.postToDiscussion(discussion.id, { text: 'hello', images: [image], mentions: [discussion.members[1]!.id] })).toBe(true)
      expect(sent()).toMatchObject([{ text: 'hello', phase: 'sending' }])
      await vi.waitFor(() => expect(pc.calls('discussions.post')).toHaveLength(1))
      expect(pc.calls('discussions.post')[0]).toEqual({ id: discussion.id, ref: sent()[0]!.ref, text: 'hello', images: [image.id], mentions: [discussion.members[1]!.id] })
      const own = post(discussion, 2, 'hello', { images: [image], ref: sent()[0]!.ref })
      if (toldFirst) {
        pc.tell('discussions.posts', { discussionId: discussion.id, posts: [own] })
        expect(sent()).toEqual([])
      }
      answer(own)
      await vi.waitFor(() => expect(texts()).toEqual(['hello', 'hello']))
      expect(sent()).toEqual([])
      if (!toldFirst) pc.tell('discussions.posts', { discussionId: discussion.id, posts: [own] })
      expect(texts()).toHaveLength(2)
    }
  })

  it('keeps one refused, for the composer to take back', async () => {
    const { discussion, sent } = await open(() => new Refused(-32000, 'discussion-member-busy'))
    discussions.postToDiscussion(discussion.id, { text: 'later', images: [], mentions: [] })
    await vi.waitFor(() => expect(sent()).toMatchObject([{ text: 'later', phase: 'failed', uncertain: false }]))
    expect(discussions.takeDelivery(discussion.id, sent()[0]!.ref)?.text).toBe('later')
    expect(sent()).toEqual([])
  })

  it('sends one again under the same ref after a dropped link', async () => {
    const { discussion, hello, pc, sent } = await open(() => new Promise(() => {}))
    discussions.postToDiscussion(discussion.id, { text: 'again', images: [], mentions: [] })
    await vi.waitFor(() => expect(pc.calls('discussions.post')).toHaveLength(1))
    pc.drop()
    await vi.waitFor(() => expect(sent()).toMatchObject([{ phase: 'failed', uncertain: true }]))
    const { ref } = sent()[0]!
    const back = serve({ 'discussions.list': () => [discussion], 'discussions.posts': () => [hello], 'discussions.post': () => post(discussion, 2, 'again', { ref }) })
    await session.connect(computer.key)
    await discussions.loadPosts(discussion.id)
    expect(sent()).toHaveLength(1)
    discussions.retryDelivery(discussion.id, ref)
    await vi.waitFor(() => expect(sent()).toEqual([]))
    expect(back.calls('discussions.post')).toMatchObject([{ ref, text: 'again' }])
    expect(held().posts[discussion.id]?.map((each) => each.text)).toEqual(['hello', 'again'])
  })

  it('finds one that did arrive before the link dropped', async () => {
    const { discussion, hello, pc, sent } = await open(() => new Promise(() => {}))
    discussions.postToDiscussion(discussion.id, { text: 'made it', images: [], mentions: [] })
    await vi.waitFor(() => expect(pc.calls('discussions.post')).toHaveLength(1))
    pc.drop()
    await vi.waitFor(() => expect(sent()[0]?.phase).toBe('failed'))
    serve({ 'discussions.list': () => [discussion], 'discussions.posts': () => [hello, post(discussion, 2, 'made it', { ref: sent()[0]!.ref })] })
    await session.connect(computer.key)
    await discussions.loadPosts(discussion.id)
    expect(sent()).toEqual([])
  })

  it('sends in the order said', async () => {
    const answers: ((value: unknown) => void)[] = []
    const { discussion, pc, texts } = await open(() => new Promise((resolve) => { answers.push(resolve) }))
    discussions.postToDiscussion(discussion.id, { text: 'one', images: [], mentions: [] })
    discussions.postToDiscussion(discussion.id, { text: 'two', images: [], mentions: [] })
    await vi.waitFor(() => expect(pc.calls('discussions.post')).toHaveLength(1))
    answers[0]!(post(discussion, 2, 'one', { ref: pc.calls('discussions.post')[0]!.ref }))
    await vi.waitFor(() => expect(pc.calls('discussions.post')).toHaveLength(2))
    answers[1]!(post(discussion, 3, 'two', { ref: pc.calls('discussions.post')[1]!.ref }))
    await vi.waitFor(() => expect(texts()).toEqual(['hello', 'one', 'two']))
  })

  it('changes nothing from a phone that only views', async () => {
    const { discussion, pc } = await open(() => new Refused(RPC_ERROR.internal, 'no'), { access: 'view' })
    expect(await discussions.controlDiscussion(discussion.id, 'pause')).toBe(false)
    expect(await discussions.setDiscussionPinned(discussion.id, true)).toBe(false)
    expect(await discussions.deleteDiscussion(discussion.id)).toBe(false)
    expect([...pc.calls('discussions.control'), ...pc.calls('discussions.setPinned'), ...pc.calls('discussions.delete')]).toEqual([])
    expect(held().discussions[discussion.id]).toBeDefined()
  })
})

describe('changing a group chat', () => {
  it('shows the answer unless something newer was told', async () => {
    const discussion = group({ state: 'running', updatedAt: 5 })
    let answer = (_discussion: Discussion) => {}
    const pc = serve({ 'discussions.list': () => [discussion], 'discussions.control': () => new Promise((resolve) => { answer = resolve }) })
    await session.connect(computer.key)
    const pausing = discussions.controlDiscussion(discussion.id, 'pause')
    await vi.waitFor(() => expect(pc.calls('discussions.control')).toEqual([{ id: discussion.id, action: 'pause' }]))
    pc.tell('discussions.changed', { discussion: { ...discussion, state: 'paused', updatedAt: 9 } })
    answer({ ...discussion, state: 'pausing', updatedAt: 6 })
    expect(await pausing).toBe(true)
    expect(held().discussions[discussion.id]?.state).toBe('paused')
  })

  it('drops one deleted with its posts and what was written for it', async () => {
    const discussion = group()
    serve({ 'discussions.list': () => [discussion], 'discussions.delete': () => ({ ok: true }) })
    await session.connect(computer.key)
    await discussions.loadPosts(discussion.id)
    session.setDraftText(discussion.id, 'half a thought')
    expect(await discussions.deleteDiscussion(discussion.id)).toBe(true)
    expect(held()).toMatchObject({ discussions: {}, posts: {}, deliveries: {} })
    expect(session.useSession.getState().drafts[discussion.id]).toBeUndefined()
  })

  it('reads a text file piece by piece, and only the beginning of a long one', async () => {
    const discussion = group()
    const file = { id: 'a'.repeat(64) + '.discussion-text', name: 'notes.md' }
    const contents = ['字'.repeat(30_000), 'x'.repeat(300_000)].map((text) => new TextEncoder().encode(text))
    for (const content of contents) {
      const pc = serve({
        'discussions.list': () => [discussion],
        'discussions.readText': ({ offset, length }) => ({ data: toBase64(content.subarray(Number(offset), Number(offset) + Number(length))) })
      })
      await session.connect(computer.key)
      const read = await discussions.readDiscussionText(discussion.id, crypto.randomUUID(), file)
      if (content === contents[0]) expect(read).toEqual({ text: '字'.repeat(30_000), cut: false })
      else expect(read).toEqual({ text: 'x'.repeat(128 * 1024), cut: true })
      expect(pc.calls('discussions.readText').length).toBeLessThanOrEqual(3)
    }
  })
})

describe('a member’s conversation', () => {
  const chatOf = (discussion: Discussion, seat: number, changes: Record<string, unknown> = {}) => Conversation.parse({
    id: discussion.members[seat]!.conversationId, title: 'Member', titleLocked: false, agent: 'claude', workspacePath: '/work', projectPaths: ['/work'], managedWorkspace: false,
    sessionId: 's1', createdAt: 1, updatedAt: 1, discussionId: discussion.id, ...changes
  })
  const waiting = { chat: { turn: 'awaiting', request: approval } }

  it('opens its group once known', async () => {
    const discussion = group()
    const { conversationId } = discussion.members[0]!
    expect(discussions.conversationRoute(conversationId)).toEqual({ name: 'chat', id: conversationId })
    serve({ 'discussions.list': () => [discussion] })
    await session.connect(computer.key)
    expect(discussions.conversationRoute(conversationId)).toEqual({ name: 'discussion', id: discussion.id })
  })

  it('is not told of while its group is looked at, and is from anywhere else', async () => {
    const discussion = group()
    const pc = serve({ 'discussions.list': () => [discussion], 'conversations.list': () => [chatOf(discussion, 0, { chat: { turn: 'running' } }), chatOf(discussion, 1, { chat: { turn: 'running' } })] })
    await session.connect(computer.key)
    push.showingConversations(discussion.members.map((each) => each.conversationId))
    pc.tell('conversations.changed', { conversation: chatOf(discussion, 0, { ...waiting, updatedAt: 2 }) })
    expect(notices.show).not.toHaveBeenCalled()
    push.showingConversations([])
    pc.tell('conversations.changed', { conversation: chatOf(discussion, 1, { ...waiting, updatedAt: 3 }) })
    expect(notices.show).toHaveBeenCalledTimes(1)
  })

  it('opens its group from a tapped notification that started the app', async () => {
    const discussion = group()
    const { conversationId } = discussion.members[1]!
    notices.take.mockResolvedValueOnce({ computer: computer.key, pairedAt: computer.pairedAt, conversation: conversationId })
    session.useSession.setState({ current: computer.key, status: 'offline' })
    serve({ 'discussions.list': () => [discussion], 'conversations.get': () => chatOf(discussion, 1, waiting) })
    const stop = session.startNotificationRouting()
    try {
      await session.connect(computer.key)
      // Routed before the list is in, the chat route it opens shows the group (native-navigation.tsx).
      await vi.waitFor(() => {
        const route = navigation.useNavigation.getState().stack.at(-1)
        expect(route?.name === 'chat' ? discussions.conversationRoute(route.id) : route).toEqual({ name: 'discussion', id: discussion.id })
      })
    } finally {
      stop()
    }
  })

  it('is fetched for its request to be shown when the phone has not got it', async () => {
    const discussion = group()
    const conversation = chatOf(discussion, 0, waiting)
    const pc = serve({ 'discussions.list': () => [discussion], 'conversations.get': () => conversation, 'conversations.watchChat': () => ({ items: [], before: null }) })
    await session.connect(computer.key)
    await Promise.all([session.holdConversation(conversation.id), session.watch(conversation.id)])
    expect(session.useSession.getState().conversations[conversation.id]?.discussionId).toBe(discussion.id)
    expect(session.useSession.getState().chats[conversation.id]).toBeDefined()
    // The list, which leaves out a member that does not wait, does not take it from the open page.
    await session.refresh()
    await vi.waitFor(() => expect(session.useSession.getState().conversations[conversation.id]).toBeDefined())
    session.unwatch(conversation.id)
    expect(pc.calls('conversations.get').length).toBeGreaterThan(0)
  })
})
