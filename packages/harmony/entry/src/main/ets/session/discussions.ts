import { base64Decode, concatBytes, utf8Decode, utf8Whole } from '../link/bytes'
import { isRecord, recordOrNull, textOrNull } from '../link/json'
import type { JsonRecord, JsonValue } from '../link/json'
import { RpcError } from '../link/rpc'
import type { RpcClient } from '../link/rpc'
import type { ChatImage } from '../model/chat'
import { mergePosts, parseDiscussion, parseDiscussions, parsePost, parsePosts } from '../model/discussion'
import type { Discussion, DiscussionPost } from '../model/discussion'
import type { DiscussionDelivery } from '../model/discussion-blocks'
import { say } from '../model/words'

// The connected computer's group chats (mobile-discussions), as the Android app's discussions.ts:
// the list, read whole on each connect and kept by notifications between them, the posts of those
// opened, and what the user has said in one. The link is session.ts's, which calls in here as it
// comes and goes.

export interface DiscussionHost {
  // The link now up to a computer with group chats for phones; null for none.
  link: () => RpcClient | null
  operates: () => boolean
  newRef: () => string
  failure: (error: Error) => string
  tell: (text: string) => void
  changed: () => void
}

export interface TextFileRead {
  text: string
  // Longer than a phone page can hold: only its beginning.
  cut: boolean
}

// As much of a text file as a phone page can hold.
const TEXT_LIMIT = 128 * 1024
const TEXT_CHUNK = 64 * 1024

// The JSON-RPC code of a fault inside the computer, which does not say a message was refused.
const INTERNAL_ERROR = -32603

function asError<T>(error: T): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export class Discussions {
  groups: Map<string, Discussion> = new Map<string, Discussion>()
  // By group, once its page has been opened. One not read has no entry, so a post or two told of it
  // are not taken for all of them.
  posts: Map<string, DiscussionPost[]> = new Map<string, DiscussionPost[]>()
  deliveries: Map<string, DiscussionDelivery[]> = new Map<string, DiscussionDelivery[]>()
  // Groups whose posts could not be read.
  failed: Set<string> = new Set<string>()
  // Whether the list has been read from this computer: until then a group missing from it may be one
  // not told of yet, not one deleted.
  listed: boolean = false
  private readonly host: DiscussionHost
  // How many pages show each group.
  private readonly opened: Map<string, number> = new Map<string, number>()
  // The link each group's posts were last read whole over.
  private readonly readOver: Map<string, RpcClient> = new Map<string, RpcClient>()
  // What is told while the list is being read, null for a group deleted: newer than the list.
  private told: Map<string, Discussion | null> | null = null
  // One at a time in each group, so what the user says arrives in the order it was said.
  private readonly outgoing: Map<string, Promise<void>> = new Map<string, Promise<void>>()
  // Grows as everything held is let go, for another computer or none: a late answer finds it gone.
  private epoch: number = 0

  constructor(host: DiscussionHost) {
    this.host = host
  }

  clear(): void {
    this.epoch += 1
    this.groups = new Map<string, Discussion>()
    this.posts = new Map<string, DiscussionPost[]>()
    this.deliveries = new Map<string, DiscussionDelivery[]>()
    this.failed = new Set<string>()
    this.readOver.clear()
    this.listed = false
    this.told = null
  }

  showCached(groups: Discussion[]): void {
    for (const group of groups) this.groups.set(group.id, group)
  }

  // on: the session's own, which drops what a link given up on still says.
  listen(on: (method: string, handler: (params: JsonValue) => void) => void): void {
    on('discussions.changed', (params: JsonValue) => {
      const group = isRecord(params) ? parseDiscussion(params['discussion']) : null
      if (group !== null) this.keep(group)
    })
    on('discussions.deleted', (params: JsonValue) => {
      const id = isRecord(params) ? textOrNull(params['id']) : null
      if (id !== null) this.drop(id)
    })
    on('discussions.posts', (params: JsonValue) => {
      const id = isRecord(params) ? textOrNull(params['discussionId']) : null
      if (id === null || !isRecord(params) || !this.posts.has(id)) return
      this.receive(id, parsePosts(params['posts']))
      this.host.changed()
    })
  }

  private keep(group: Discussion): void {
    if (this.told !== null) this.told.set(group.id, group)
    this.groups.set(group.id, group)
    this.host.changed()
  }

  private drop(id: string): void {
    if (this.told !== null) this.told.set(id, null)
    this.groups.delete(id)
    this.posts.delete(id)
    this.deliveries.delete(id)
    this.failed.delete(id)
    this.readOver.delete(id)
    this.host.changed()
  }

  // The list from scratch, and the posts of each group being looked at.
  async refresh(): Promise<void> {
    const rpc = this.host.link()
    if (rpc === null) return
    const told = new Map<string, Discussion | null>()
    this.told = told
    try {
      const list = parseDiscussions(await rpc.call('discussions.list', {}))
      if (this.host.link() !== rpc || this.told !== told) return
      const groups = new Map<string, Discussion>()
      for (const group of list) groups.set(group.id, group)
      told.forEach((group: Discussion | null, id: string) => {
        if (group !== null) groups.set(id, group)
        else groups.delete(id)
      })
      this.groups = groups
      this.listed = true
      this.host.changed()
    } catch (error) {
      if (this.host.link() === rpc) this.host.tell(this.host.failure(asError(error)))
    } finally {
      if (this.told === told) this.told = null
    }
    const reads: Promise<void>[] = []
    this.opened.forEach((_: number, id: string) => reads.push(this.readPosts(id)))
    await Promise.all(reads)
  }

  // A page showing the group: its posts are read now, and again on every connect while it is open.
  open(id: string): void {
    this.opened.set(id, (this.opened.get(id) ?? 0) + 1)
    void this.readPosts(id)
  }

  leave(id: string): void {
    const count = this.opened.get(id) ?? 0
    if (count > 1) this.opened.set(id, count - 1)
    else this.opened.delete(id)
  }

  // Whether every post is in as this link has them.
  settled(id: string): boolean {
    const rpc = this.host.link()
    return rpc !== null && this.readOver.get(id) === rpc
  }

  async readPosts(id: string): Promise<void> {
    const rpc = this.host.link()
    if (rpc === null) return
    if (this.failed.delete(id)) this.host.changed()
    try {
      const posts = parsePosts(await rpc.call('discussions.posts', { id: id }))
      if (this.host.link() !== rpc) return
      this.readOver.set(id, rpc)
      this.receive(id, posts)
    } catch (error) {
      if (this.host.link() !== rpc) return
      this.failed.add(id)
      // The page says it could not read them where it has none to show.
      if (this.posts.has(id)) this.host.tell(this.host.failure(asError(error)))
    }
    this.host.changed()
  }

  private receive(id: string, incoming: DiscussionPost[]): void {
    this.posts.set(id, mergePosts(this.posts.get(id) ?? [], incoming))
    const waiting = this.deliveries.get(id)
    if (waiting === undefined) return
    const refs = new Set<string | null>(incoming.map((post: DiscussionPost) => post.ref))
    this.setDeliveries(id, waiting.filter((each: DiscussionDelivery) => !refs.has(each.ref)))
  }

  private setDeliveries(id: string, next: DiscussionDelivery[]): void {
    if (next.length > 0) this.deliveries.set(id, next)
    else this.deliveries.delete(id)
  }

  // A change the user asks for; false when it did not go through, which the notice tells.
  private async change(method: string, params: JsonRecord): Promise<boolean> {
    const rpc = this.host.link()
    if (rpc === null) {
      this.host.tell(say('offline'))
      return false
    }
    if (!this.host.operates()) {
      this.host.tell(say('view_only'))
      return false
    }
    try {
      const answer = await rpc.call(method, params)
      if (this.host.link() !== rpc) return false
      // The answer is the group as it then stood; one told of since is newer.
      const group = parseDiscussion(answer)
      const known = group === null ? undefined : this.groups.get(group.id)
      if (group !== null && known !== undefined && known.updatedAt <= group.updatedAt) this.keep(group)
      return true
    } catch (error) {
      if (this.host.link() === rpc) this.host.tell(this.host.failure(asError(error)))
      return false
    }
  }

  control(id: string, action: string): Promise<boolean> {
    return this.change('discussions.control', { id: id, action: action })
  }

  setArchived(id: string, archived: boolean): Promise<boolean> {
    return this.change('discussions.setArchived', { id: id, archived: archived })
  }

  async remove(id: string): Promise<boolean> {
    const removed = await this.change('discussions.delete', { id: id })
    if (removed) this.drop(id)
    return removed
  }

  // Shown at once, then sent; false where the posts are not read yet, or no computer is reached.
  post(id: string, text: string, images: ChatImage[], mentions: string[]): boolean {
    if (!this.posts.has(id) || this.host.link() === null) return false
    const delivery: DiscussionDelivery = {
      ref: this.host.newRef(), text: text, images: images, mentions: mentions, phase: 'sending', error: null, uncertain: false
    }
    this.deliveries.set(id, this.deliveriesOf(id).concat([delivery]))
    this.host.changed()
    this.deliver(id, delivery.ref)
    return true
  }

  deliveriesOf(id: string): DiscussionDelivery[] {
    return this.deliveries.get(id) ?? []
  }

  private replace(id: string, ref: string, phase: string, error: string | null, uncertain: boolean): void {
    this.setDeliveries(id, this.deliveriesOf(id).map((each: DiscussionDelivery): DiscussionDelivery => each.ref !== ref ? each : {
      ref: each.ref, text: each.text, images: each.images, mentions: each.mentions, phase: phase, error: error, uncertain: each.uncertain || uncertain
    }))
    this.host.changed()
  }

  private failedDelivery(id: string, ref: string): DiscussionDelivery | null {
    return this.deliveriesOf(id).find((each: DiscussionDelivery) => each.ref === ref && each.phase === 'failed') ?? null
  }

  // Under the same ref, so a message the computer has after all is not said twice.
  retry(id: string, ref: string): void {
    if (this.failedDelivery(id, ref) === null) return
    this.replace(id, ref, 'sending', null, false)
    this.deliver(id, ref)
  }

  // Taken off the page, for the composer to hold again.
  takeBack(id: string, ref: string): DiscussionDelivery | null {
    const delivery = this.failedDelivery(id, ref)
    if (delivery === null) return null
    this.setDeliveries(id, this.deliveriesOf(id).filter((each: DiscussionDelivery) => each !== delivery))
    this.host.changed()
    return delivery
  }

  private deliver(id: string, ref: string): void {
    const epoch = this.epoch
    const previous = this.outgoing.get(id) ?? Promise.resolve()
    const sending: Promise<void> = previous.then(async () => {
      const delivery = this.deliveriesOf(id).find((each: DiscussionDelivery) => each.ref === ref)
      if (this.epoch !== epoch || delivery === undefined || delivery.phase !== 'sending') return
      const rpc = this.host.link()
      try {
        if (rpc === null) throw new Error(say('offline'))
        const params: JsonRecord = { id: id, ref: ref, text: delivery.text, mentions: delivery.mentions }
        if (delivery.images.length > 0) params['images'] = delivery.images.map((image: ChatImage) => image.id)
        const post = parsePost(await rpc.call('discussions.post', params))
        // Deleted meanwhile: its posts stay gone.
        if (this.epoch !== epoch || !this.posts.has(id)) return
        if (post !== null) this.receive(id, [post])
        // Taken, whatever the answer looks like: the post itself comes with the posts.
        this.setDeliveries(id, this.deliveriesOf(id).filter((each: DiscussionDelivery) => each.ref !== ref))
        this.host.changed()
      } catch (error) {
        if (this.epoch !== epoch) return
        // No answer, or none that says it was refused: the computer may have it.
        const uncertain = rpc !== null && (!(error instanceof RpcError) || error.code === INTERNAL_ERROR)
        this.replace(id, ref, 'failed', this.host.failure(asError(error)), uncertain)
      }
    }).finally(() => {
      if (this.outgoing.get(id) === sending) this.outgoing.delete(id)
    })
    this.outgoing.set(id, sending)
  }

  // A text file sent in the group, read from the computer in chunks; null where it cannot be.
  async readText(id: string, postId: string, fileId: string): Promise<TextFileRead | null> {
    const rpc = this.host.link()
    if (rpc === null) return null
    const parts: Uint8Array[] = []
    let size = 0
    try {
      while (size <= TEXT_LIMIT) {
        const answer = recordOrNull(await rpc.call('discussions.readText', { id: id, postId: postId, fileId: fileId, offset: size, length: TEXT_CHUNK }))
        const data = answer === null ? null : textOrNull(answer['data'])
        if (data === null || this.host.link() !== rpc) return null
        const part = base64Decode(data)
        parts.push(part)
        size += part.length
        if (part.length < TEXT_CHUNK) break
      }
      const bytes = concatBytes(parts)
      if (size <= TEXT_LIMIT) return { text: utf8Decode(bytes), cut: false }
      // The limit can fall inside a character.
      const head = bytes.subarray(0, TEXT_LIMIT)
      return { text: utf8Decode(head.subarray(0, utf8Whole(head))), cut: true }
    } catch {
      return null
    }
  }
}
