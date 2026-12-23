import { researchRound, reviewRound, type Discussion, type DiscussionPost } from '@antumi/protocol'
import type { DiscussionDelivery } from './discussion-deliveries'
import { researchStage, reviewStage } from './discussion-progress'
import { t } from './i18n'

// A group chat's posts in reading order, with a line where a round or a step begins: the topic,
// then the rounds as the format has them, then what the user has just sent.

export type DiscussionBlock =
  | { key: string; kind: 'topic' }
  | { key: string; kind: 'line'; text: string }
  | { key: string; kind: 'user'; post: DiscussionPost }
  | { key: string; kind: 'member'; post: DiscussionPost }
  | { key: string; kind: 'delivery'; delivery: DiscussionDelivery }

type Group = Pick<Discussion, 'format' | 'members' | 'formerMembers' | 'chairId'>

export function discussionBlocks(discussion: Group, posts: readonly DiscussionPost[], deliveries: readonly DiscussionDelivery[] = []): DiscussionBlock[] {
  const said = discussion.format === 'free' ? posts.map((post) => postBlock(discussion, post))
    : discussion.format === 'review' ? reviewBlocks(discussion, posts)
    : discussion.format === 'research' ? researchBlocks(discussion, posts)
    : roundBlocks(discussion, posts)
  return [
    { key: 'topic', kind: 'topic' },
    ...said,
    ...deliveries.map((delivery): DiscussionBlock => ({ key: `sent:${delivery.ref}`, kind: 'delivery', delivery }))
  ]
}

function memberName(discussion: Group, id: string | null): string {
  return [...discussion.members, ...discussion.formerMembers].find((member) => member.id === id)?.name ?? t('removedMember')
}

function postBlock(discussion: Group, post: DiscussionPost): DiscussionBlock {
  if (post.kind === 'user') return { key: post.id, kind: 'user', post }
  if (post.kind === 'notice') return { key: post.id, kind: 'line', text: post.text }
  // A free chat member that had nothing to add takes one faint line.
  if (discussion.format === 'free' && post.skipped) return { key: post.id, kind: 'line', text: t('memberSkipped', { name: memberName(discussion, post.memberId) }) }
  return { key: post.id, kind: 'member', post }
}

function byRound(posts: readonly DiscussionPost[]): [number, DiscussionPost[]][] {
  const rounds = new Map<number, DiscussionPost[]>()
  for (const post of posts) {
    const list = rounds.get(post.round)
    if (list) list.push(post)
    else rounds.set(post.round, [post])
  }
  return [...rounds]
}

// The posts of one kind first, as they were written side by side; the rest as they came.
function leading(list: readonly DiscussionPost[], first: (post: DiscussionPost) => boolean): DiscussionPost[] {
  return [...list.filter(first), ...list.filter((post) => !first(post))]
}

function roundBlocks(discussion: Group, posts: readonly DiscussionPost[]): DiscussionBlock[] {
  const moves = posts.filter((post) => post.topic)
  return byRound(posts).flatMap(([round, list]) => {
    const blocks: DiscussionBlock[] = []
    const moved = list.find((post) => post.topic)
    if (moved) blocks.push({ key: `topic:${moved.id}`, kind: 'line', text: t('discussionNewTopic') }, { key: moved.id, kind: 'user', post: moved })
    if (round > 0) {
      // Rounds count from the topic then discussed.
      const since = moves.findLast((post) => post.round <= round)
      const what = list.some((post) => post.kind === 'opening') ? t('independentAnswers') : list.some((post) => post.kind === 'rebuttal') ? t('mutualResponses') : null
      const label = t('discussionRound', { round: round - (since ? since.round - 1 : 0) })
      blocks.push({ key: `round:${round}`, kind: 'line', text: what ? `${label} · ${what}` : label })
    }
    for (const post of leading(list.filter((each) => !each.topic), (each) => each.kind === 'opening')) {
      if (post.kind === 'summary') blocks.push({ key: `end:${post.id}`, kind: 'line', text: t('discussionEnded', { name: memberName(discussion, post.memberId ?? discussion.chairId) }) })
      blocks.push(postBlock(discussion, post))
    }
    return blocks
  })
}

function reviewBlocks(discussion: Group, posts: readonly DiscussionPost[]): DiscussionBlock[] {
  return byRound(posts).flatMap(([round, list]) => {
    const blocks: DiscussionBlock[] = []
    const { stage, version } = reviewRound(Math.max(round, 1))
    const label = reviewStage(stage, version)
    if (round > 0) blocks.push({ key: `round:${round}`, kind: 'line', text: stage === 'review' ? `${label} · ${t('reviewedAlone')}` : label })
    for (const post of leading(list, (each) => stage === 'review' && each.stage === 'review')) {
      if (post.stage === 'final') blocks.push({ key: `end:${post.id}`, kind: 'line', text: t(post.verdict === 'pass' ? 'allPassedFinal' : 'finalWithoutPass', { version: post.version ?? 1 }) })
      blocks.push(postBlock(discussion, post))
    }
    return blocks
  })
}

function researchBlocks(discussion: Group, posts: readonly DiscussionPost[]): DiscussionBlock[] {
  return byRound(posts).flatMap(([round, list]) => {
    const stage = researchRound(Math.max(round, 1))
    const label = researchStage(stage)
    return [
      ...(round > 0 ? [{ key: `round:${round}`, kind: 'line' as const, text: stage === 'research' ? `${label} · ${t('reviewedAlone')}` : label }] : []),
      ...leading(list, (post) => stage === 'research' && post.stage === 'research').map((post) => postBlock(discussion, post))
    ]
  })
}

// A post that ends a discussion, in a card of its own and always open.
export function closingPost(post: Pick<DiscussionPost, 'kind' | 'state'>): boolean {
  return post.kind === 'summary' && post.state === 'done'
}

// Why a member's post failed: the reason in words, and what its agent said, kept on the lines after
// the code.
export function failedPost(error: string | null): { reason: string; detail: string } {
  const [code = '', ...said] = (error ?? '').split('\n')
  return { reason: reasonWords(code), detail: said.join('\n').trim() }
}

function reasonWords(code: string): string {
  switch (code) {
    case '': return t('unknownReason')
    case 'interrupted': return t('postReasonInterrupted')
    case 'agent-lost': return t('postReasonLost')
    case 'no-reply': return t('postReasonNoReply')
    case 'chat-start-failed':
    case 'chat-start-timeout':
    case 'chat-session-lost': return t('postReasonStart')
    default: return code
  }
}
