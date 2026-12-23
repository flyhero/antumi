import type { Discussion, DiscussionMember, DiscussionPost } from './discussion'
import { closingTitle, discussionBlocks } from './discussion-blocks'
import type { DiscussionBlock, DiscussionDelivery } from './discussion-blocks'
import { memberSeat } from './discussion-progress'
import { say } from './words'

// A group chat's page as the rows its list builds: each block with who says it, and a version that
// changes only when what the row shows does, so a member starting to speak redraws its own post.

export interface PostRow {
  key: string
  version: string
  block: DiscussionBlock
  // Who says it, null for what no member of the group, past or present, said.
  member: DiscussionMember | null
  name: string
  // The member's seat or part, '' for none.
  tag: string
  // It is no longer in the group.
  left: boolean
  // Its turn waits on the user.
  awaiting: boolean
  // What a closing post is, as its card's tag; '' for any other.
  title: string
}

// A short role (「反对方」) names a member's part where its seat does not.
const SHORT_ROLE = 8

function partOf(discussion: Discussion, member: DiscussionMember): string {
  const seat = memberSeat(discussion, member.id)
  if (seat.length > 0) return seat
  return member.role.length <= SHORT_ROLE ? member.role : ''
}

export function postRows(discussion: Discussion, posts: DiscussionPost[], deliveries: DiscussionDelivery[], awaiting: string[]): PostRow[] {
  return discussionBlocks(discussion, posts, deliveries).map((block: DiscussionBlock): PostRow => {
    const post = block.kind === 'member' ? block.post : null
    const present = post === null ? undefined : discussion.members.find((each: DiscussionMember) => each.id === post.memberId)
    const former = post === null || present !== undefined ? undefined : discussion.formerMembers.find((each: DiscussionMember) => each.id === post.memberId)
    const member = present ?? former ?? null
    const tag = present !== undefined ? partOf(discussion, present) : ''
    const waits = post !== null && post.state === 'pending' && post.memberId !== null && awaiting.indexOf(post.memberId) >= 0
    const title = post !== null ? closingTitle(discussion, post) : ''
    const name = member !== null ? member.name : post !== null ? say('removed_member') : ''
    const said = block.post !== null ? `${block.post.state}:${block.post.updatedAt}:${block.post.text.length}:${block.post.verdict ?? ''}` : ''
    const sent = block.delivery !== null ? `${block.delivery.phase}:${block.delivery.uncertain}:${block.delivery.error ?? ''}` : ''
    const opening = block.kind === 'topic' && discussion.openingAttachments !== null
      ? `${discussion.openingAttachments.images.length}:${discussion.openingAttachments.files.length}` : ''
    return {
      key: block.key, version: [block.kind, block.text, said, sent, opening, name, tag, former !== undefined, waits, title].join('|'),
      block: block, member: member, name: name, tag: tag, left: former !== undefined, awaiting: waits, title: title
    }
  })
}
