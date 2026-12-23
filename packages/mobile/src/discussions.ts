import { randomUUID } from 'expo-crypto'
import { create } from 'zustand'
import {
  checkArchiveDiscussion, mergePosts, RPC_ERROR, RpcError,
  type Discussion, type DiscussionAction, type DiscussionPost, type DiscussionTextFile, type RpcMethod, type RpcParams, type RpcResult
} from '@antumi/protocol'
import type { MobileConnection } from '@antumi/protocol/mobile'
import { fromBase64 } from './base64'
import type { DraftImage } from './chat-drafts'
import { LiveListUpdates } from './conversation-notifications'
import { withoutDelivered, type DiscussionDelivery } from './discussion-deliveries'
import { groupOfMember } from './discussion-rows'
import { t } from './i18n'
import type { Route } from './navigation'
import { requestFailure } from './request-failure'

// The connected computer's group chats (mobile-discussions): the list, read whole on each connect
// and refresh and kept by notifications between them, the posts of those opened, and what the user
// has said in one. The link itself is session.ts's, which calls in here as it comes and goes.

type State = {
  discussions: Record<string, Discussion>
  // By group, once its page has been opened. One not read has no entry, so a post or two told of it
  // are not taken for all of them.
  posts: Record<string, DiscussionPost[]>
  deliveries: Record<string, readonly DiscussionDelivery[]>
}

export const useDiscussions = create<State>()(() => ({ discussions: {}, posts: {}, deliveries: {} }))

type Host = {
  // Whether this link is still the one the phone holds.
  current: () => boolean
  say: (text: string) => void
  // The list changed: to be cached.
  changed: () => void
  // The group is gone, and with it what was written for it.
  removed: (id: string) => void
}

type Attached = { link: MobileConnection; host: Host; updates: LiveListUpdates<Discussion> }
let attached: Attached | null = null
let refreshes = 0
// Grows as the list starts over, for another computer or none, so a late answer finds it gone.
let epoch = 0

function live(): Attached | null {
  return attached?.host.current() ? attached : null
}

export function clearDiscussions(): void {
  epoch++
  useDiscussions.setState({ discussions: {}, posts: {}, deliveries: {} })
}

export function showCachedDiscussions(discussions: readonly Discussion[]): void {
  useDiscussions.setState({ discussions: Object.fromEntries(discussions.map((discussion) => [discussion.id, discussion])) })
}

// Before the link starts receiving. A computer without group chats for phones has none to show,
// whatever an earlier connection cached.
export function attachDiscussions(link: MobileConnection, host: Host): void {
  attached = null
  if (!link.welcome.features.includes('mobile-discussions')) {
    clearDiscussions()
    return
  }
  const own: Attached = { link, host, updates: new LiveListUpdates<Discussion>() }
  attached = own
  link.on('discussions.changed', ({ discussion }) => {
    if (live() === own) keep(own, discussion)
  })
  link.on('discussions.deleted', ({ id }) => {
    if (live() === own) drop(own, id)
  })
  link.on('discussions.posts', ({ discussionId, posts }) => {
    if (live() === own) receivePosts(discussionId, posts)
  })
}

function keep(own: Attached, discussion: Discussion): void {
  own.updates.changed(discussion)
  useDiscussions.setState((state) => ({ discussions: { ...state.discussions, [discussion.id]: discussion } }))
  own.host.changed()
}

function drop(own: Attached, id: string): void {
  own.updates.deleted(id)
  useDiscussions.setState((state) => {
    const { [id]: _gone, ...discussions } = state.discussions
    const { [id]: _posts, ...posts } = state.posts
    const { [id]: _deliveries, ...deliveries } = state.deliveries
    return { discussions, posts, deliveries }
  })
  own.host.removed(id)
  own.host.changed()
}

// The list from scratch, what is told meanwhile winning over it.
export async function refreshDiscussions(): Promise<void> {
  const own = live()
  if (!own) return
  const id = ++refreshes
  const merge = own.updates.snapshot()
  try {
    const list = await own.link.call('discussions.list', {})
    if (live() !== own || id !== refreshes) return
    useDiscussions.setState({ discussions: merge(list) })
    own.host.changed()
  } catch (error) {
    if (live() === own) own.host.say(requestFailure(error))
  }
}

function receivePosts(id: string, incoming: readonly DiscussionPost[], opened = false): void {
  useDiscussions.setState((state) => {
    const known = state.posts[id]
    if (!known && !opened) return state
    return {
      posts: { ...state.posts, [id]: mergePosts(known ?? [], incoming) },
      deliveries: { ...state.deliveries, [id]: withoutDelivered(state.deliveries[id] ?? [], incoming) }
    }
  })
}

// Every post, read as the page is shown; true once they are in.
export async function loadPosts(id: string): Promise<boolean> {
  const own = live()
  if (!own) return false
  try {
    const posts = await own.link.call('discussions.posts', { id })
    if (live() !== own) return false
    receivePosts(id, posts, true)
    return true
  } catch (error) {
    if (live() === own) own.host.say(requestFailure(error))
    return false
  }
}

// Where a conversation opens: the group page for a member of a group chat the phone knows.
export function conversationRoute(id: string): Route {
  const group = groupOfMember(useDiscussions.getState().discussions, id)
  return group ? { name: 'discussion', id: group } : { name: 'chat', id }
}

async function call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M> | null> {
  const own = live()
  if (!own) return null
  if (own.link.welcome.access !== 'operate') {
    own.host.say(t('viewOnly'))
    return null
  }
  try {
    const result = await own.link.call(method, params)
    return live() === own ? result : null
  } catch (error) {
    if (live() === own) own.host.say(requestFailure(error))
    return null
  }
}

// The answer to a change is the group as it then stood; one told of since is newer.
async function change(changing: Promise<Discussion | null>): Promise<boolean> {
  const discussion = await changing
  const own = live()
  if (!discussion || !own) return discussion !== null
  const known = useDiscussions.getState().discussions[discussion.id]
  if (known && known.updatedAt <= discussion.updatedAt) keep(own, discussion)
  return true
}

export function controlDiscussion(id: string, action: DiscussionAction): Promise<boolean> {
  return change(call('discussions.control', { id, action }))
}

export function setDiscussionPinned(id: string, pinned: boolean): Promise<boolean> {
  return change(call('discussions.setPinned', { id, pinned }))
}

export function canArchiveDiscussion(discussion: Discussion): boolean {
  return checkArchiveDiscussion(discussion) === null
}

export function setDiscussionArchived(id: string, archived: boolean): Promise<boolean> {
  return change(call('discussions.setArchived', { id, archived }))
}

export async function deleteDiscussion(id: string): Promise<boolean> {
  const removed = (await call('discussions.delete', { id })) !== null
  const own = live()
  if (removed && own) drop(own, id)
  return removed
}

function setDeliveries(id: string, next: (deliveries: readonly DiscussionDelivery[]) => readonly DiscussionDelivery[]): void {
  useDiscussions.setState((state) => ({ deliveries: { ...state.deliveries, [id]: next(state.deliveries[id] ?? []) } }))
}

// Shown at once, then sent; false where the posts are not read yet, or no computer is reached.
export function postToDiscussion(id: string, message: { text: string; images: DraftImage[]; mentions: string[] }): boolean {
  if (!useDiscussions.getState().posts[id] || !live()) return false
  const delivery: DiscussionDelivery = {
    ...message, ref: randomUUID(), at: Date.now(), phase: 'sending', error: null, uncertain: false
  }
  setDeliveries(id, (deliveries) => [...deliveries, delivery])
  deliver(id, delivery.ref)
  return true
}

// Under the same ref, so a message the computer has after all is not said twice.
export function retryDelivery(id: string, ref: string): void {
  if (!useDiscussions.getState().deliveries[id]?.some((each) => each.ref === ref && each.phase === 'failed')) return
  setDeliveries(id, (deliveries) => deliveries.map((each) => each.ref === ref ? { ...each, phase: 'sending', error: null } : each))
  deliver(id, ref)
}

// Taken off the page, for the composer to hold again.
export function takeDelivery(id: string, ref: string): DiscussionDelivery | null {
  const delivery = useDiscussions.getState().deliveries[id]?.find((each) => each.ref === ref && each.phase === 'failed') ?? null
  if (delivery) setDeliveries(id, (deliveries) => deliveries.filter((each) => each !== delivery))
  return delivery
}

// One at a time in each group, so what the user says arrives in the order it was said.
const outgoing = new Map<string, Promise<void>>()

function deliver(id: string, ref: string): void {
  const started = epoch
  const sending = (outgoing.get(id) ?? Promise.resolve()).then(async () => {
    const delivery = useDiscussions.getState().deliveries[id]?.find((each) => each.ref === ref)
    if (epoch !== started || delivery?.phase !== 'sending') return
    const own = live()
    try {
      if (!own) throw new Error(t('offline'))
      const post = await own.link.call('discussions.post', {
        id, ref, text: delivery.text, mentions: delivery.mentions, ...(delivery.images.length ? { images: delivery.images.map((image) => image.id) } : {})
      })
      if (epoch !== started) return
      receivePosts(id, [post])
    } catch (error) {
      if (epoch !== started) return
      // No answer, or none that says it was refused: the computer may have it.
      const uncertain = own !== null && (!(error instanceof RpcError) || error.code === RPC_ERROR.internal)
      setDeliveries(id, (deliveries) => deliveries.map((each) => each.ref === ref
        ? { ...each, phase: 'failed', error: requestFailure(error), uncertain: each.uncertain || uncertain } : each))
    }
  }).finally(() => { if (outgoing.get(id) === sending) outgoing.delete(id) })
  outgoing.set(id, sending)
}

// As much of a text file as a phone page can hold; a longer one shows its beginning.
const TEXT_LIMIT = 128 * 1024
const TEXT_CHUNK = 64 * 1024

export async function readDiscussionText(id: string, postId: string, file: DiscussionTextFile): Promise<{ text: string; cut: boolean } | null> {
  const own = live()
  if (!own) return null
  const parts: Uint8Array[] = []
  let size = 0
  try {
    while (size <= TEXT_LIMIT) {
      const { data } = await own.link.call('discussions.readText', { id, postId, fileId: file.id, offset: size, length: TEXT_CHUNK })
      if (live() !== own) return null
      const part = fromBase64(data)
      parts.push(part)
      size += part.length
      if (part.length < TEXT_CHUNK) break
    }
  } catch {
    return null
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  const cut = size > TEXT_LIMIT
  const text = new TextDecoder().decode(cut ? bytes.subarray(0, TEXT_LIMIT) : bytes)
  // The limit can fall inside a character.
  return { text: cut ? text.replace(/�+$/, '') : text, cut }
}
