import type { DiscussionPost } from '@antumi/protocol'
import type { DraftImage } from './chat-drafts'

// What the user said in a group chat and the computer has not yet answered for, shown at the end of
// the posts until the post with its ref is in. The computer knows a message by its ref too, so one
// sent again is never said twice.

export type DiscussionDelivery = {
  ref: string
  text: string
  images: DraftImage[]
  // The members it names, as picked from the text when it was sent.
  mentions: string[]
  at: number
  phase: 'sending' | 'failed'
  error: string | null
  // Whether the computer may have it all the same: the link dropped before an answer.
  uncertain: boolean
}

// The messages still to show once these posts are in.
export function withoutDelivered(deliveries: readonly DiscussionDelivery[], posts: readonly DiscussionPost[]): readonly DiscussionDelivery[] {
  if (deliveries.length === 0) return deliveries
  const refs = new Set(posts.map((post) => post.ref))
  return deliveries.filter((delivery) => !refs.has(delivery.ref))
}
