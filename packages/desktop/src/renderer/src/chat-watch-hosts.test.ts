import { container } from './test-dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ChatItem, DiscussionPost } from '@antumi/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { receiveChatItems, useChat } from './chat-state'
import { useHeldChat } from './chat-watch'
import { useOpenDiscussionPosts } from './discussions'
import { HostScope } from './host-scope'
import { coreOf, removeHost } from './hosts'
import { BOX, byId, connected, discussion, fakeCore, HERE, outOfReach, uuid } from './test-two-hosts'

const id = uuid(1)
function Shown() {
  useHeldChat(BOX, id)
  return null
}
const settled = () => act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve() })
const core = () => fakeCore({ 'conversations.watchChat': () => ({ items: [], before: null, pending: [], queued: [] }) })

afterEach(() => {
  removeHost(HERE)
  removeHost(BOX)
})

it('shows what the last connection said until the new one has answered', async () => {
  const page = (text: string) => ({ items: [{ id: 'a', stageId: uuid(9), at: 1, revision: 1, kind: 'assistant', text, streaming: false }], before: null, pending: [], queued: [] })
  const seen: string[] = []
  function Chat() {
    useHeldChat(BOX, id)
    seen.push(useChat((s) => s[id]?.items.map((item) => item.kind === 'assistant' ? item.text : '').join() ?? 'nothing'))
    return null
  }
  connected(HERE)
  connected(BOX, { rpc: fakeCore({ 'conversations.watchChat': () => page('before') }).rpc })
  const root = createRoot(container().element)
  act(() => root.render(createElement(Chat)))
  await settled()
  act(() => outOfReach(BOX))
  act(() => coreOf(BOX).setState({ rpc: fakeCore({ 'conversations.watchChat': () => page('after') }).rpc, connection: 'connected' }))
  expect(useChat.getState()[id]).toBeDefined()
  await settled()
  expect([...new Set(seen)]).toEqual(['nothing', 'before', 'after'])
  expect(seen.lastIndexOf('nothing')).toBeLessThan(seen.indexOf('before'))
  act(() => root.unmount())
  expect(useChat.getState()[id]).toBeUndefined()
})

describe('what was said while a computer was out of reach', () => {
  const settle = async (rpc: ReturnType<typeof fakeCore>['rpc']) => {
    act(() => outOfReach(BOX))
    act(() => coreOf(BOX).setState({ rpc, connection: 'connected' }))
    await settled()
  }

  it('follows what a chat had, in order and once, with what is said from then on', async () => {
    const said = (n: number, text: string) => ({ id: `m${n}`, stageId: uuid(9), at: n, revision: 1, kind: 'assistant', text, streaming: false })
    const page = (...items: ReturnType<typeof said>[]) => fakeCore({ 'conversations.watchChat': () => ({ items, before: null, pending: [], queued: [] }) }).rpc
    const shown = () => useChat.getState()[id]?.items.map((item) => item.kind === 'assistant' ? item.text : '')
    connected(HERE)
    connected(BOX, { rpc: page(said(1, 'one'), said(2, 'tw')) })
    const root = createRoot(container().element)
    act(() => root.render(createElement(Shown)))
    await settled()
    await settle(page(said(1, 'one'), said(2, 'two'), said(3, 'three'), said(4, 'four')))
    receiveChatItems(id, [ChatItem.parse(said(4, 'four')), ChatItem.parse(said(5, 'five'))])
    expect(shown()).toEqual(['one', 'two', 'three', 'four', 'five'])
    act(() => root.unmount())
  })

  it('follows what a group chat had, in order and once', async () => {
    const said = (n: number, text: string, patch: Partial<DiscussionPost> = {}) => DiscussionPost.parse({
      id: uuid(20 + n), discussionId: id, sequence: n, round: 1, memberId: null, kind: 'user', text, mentions: [], state: 'done', error: null, createdAt: n, updatedAt: n, ...patch
    })
    const first = fakeCore({ 'discussions.posts': () => [said(1, 'one'), said(2, '', { state: 'pending' })] })
    const again = fakeCore({ 'discussions.posts': () => [said(1, 'one'), said(2, 'two', { updatedAt: 9 }), said(3, 'three')] })
    const seen: (string[] | undefined)[] = []
    function Group() {
      seen.push(useOpenDiscussionPosts(id)?.map(({ text }) => text))
      return null
    }
    connected(HERE)
    connected(BOX, { rpc: first.rpc, discussions: byId(discussion(1, 'Group')) })
    const root = createRoot(container().element)
    act(() => root.render(createElement(HostScope, { host: BOX }, createElement(Group))))
    await settled()
    await settle(again.rpc)
    expect(seen.at(-1)).toEqual(['one', 'two', 'three'])
    expect([first, again].map(({ methods }) => methods())).toEqual([['discussions.posts'], ['discussions.posts']])
    act(() => root.unmount())
  })
})

it.each([[true, true], [false, false]])('keeps a chat of a computer out of reach beside another (%s): %s', async (beside, kept) => {
  const first = core()
  if (beside) connected(HERE)
  connected(BOX, { rpc: first.rpc })
  const root = createRoot(container().element)
  act(() => root.render(createElement(Shown)))
  await settled()
  expect(useChat.getState()[id]).toBeDefined()
  act(() => outOfReach(BOX))
  expect(useChat.getState()[id] !== undefined).toBe(kept)

  // Back, it is read anew from the core there is now.
  const again = core()
  act(() => coreOf(BOX).setState({ rpc: again.rpc, connection: 'connected' }))
  await settled()
  expect(again.methods()).toContain('conversations.watchChat')
  expect(useChat.getState()[id]).toBeDefined()
  act(() => root.unmount())
  expect(useChat.getState()[id]).toBeUndefined()
})
