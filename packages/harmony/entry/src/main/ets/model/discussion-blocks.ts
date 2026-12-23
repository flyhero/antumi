import type { ChatImage } from './chat'
import { researchRound, reviewRound } from './discussion'
import type { Discussion, DiscussionPost } from './discussion'
import { memberNamed, researchStage, reviewStage } from './discussion-progress'
import { say } from './words'

// A group chat's posts in reading order, with a line where a round or a step begins, as the Android
// app's discussion-blocks.ts: the topic, the rounds as the format has them, what was just sent.

// What the user said and the computer has not answered for yet, shown until the post with its ref
// is in. The computer knows a message by its ref too, so one sent again is never said twice.
export interface DiscussionDelivery {
  ref: string
  text: string
  images: ChatImage[]
  mentions: string[]
  // sending or failed
  phase: string
  error: string | null
  // The computer may have it all the same: the link dropped before an answer.
  uncertain: boolean
}

export interface DiscussionBlock {
  key: string
  // topic, line, user, member or delivery
  kind: string
  // A line's words.
  text: string
  post: DiscussionPost | null
  delivery: DiscussionDelivery | null
}

function line(key: string, text: string): DiscussionBlock {
  return { key: key, kind: 'line', text: text, post: null, delivery: null }
}

function said(discussion: Discussion, post: DiscussionPost): DiscussionBlock {
  if (post.kind === 'notice') return line(post.id, post.text)
  // A free chat member that had nothing to add takes one faint line.
  if (discussion.format === 'free' && post.skipped) return line(post.id, say('member_skipped', memberNamed(discussion, post.memberId)))
  return { key: post.id, kind: post.kind === 'user' ? 'user' : 'member', text: '', post: post, delivery: null }
}

interface Round {
  round: number
  posts: DiscussionPost[]
}

function byRound(posts: DiscussionPost[]): Round[] {
  const rounds: Round[] = []
  for (const post of posts) {
    const held = rounds.find((each: Round) => each.round === post.round)
    if (held !== undefined) held.posts.push(post)
    else rounds.push({ round: post.round, posts: [post] })
  }
  return rounds
}

// The posts of one kind first, as they were written side by side; the rest as they came.
function leading(posts: DiscussionPost[], first: (post: DiscussionPost) => boolean): DiscussionPost[] {
  return posts.filter(first).concat(posts.filter((post: DiscussionPost) => !first(post)))
}

function roundtable(discussion: Discussion, posts: DiscussionPost[]): DiscussionBlock[] {
  const blocks: DiscussionBlock[] = []
  for (const each of byRound(posts)) {
    const moved = each.posts.find((post: DiscussionPost) => post.topic)
    if (moved !== undefined) blocks.push(line(`topic:${moved.id}`, say('discussion_new_topic')), said(discussion, moved))
    if (each.round > 0) {
      // Rounds count from the topic then discussed.
      let start = 0
      for (const post of posts) {
        if (post.topic && post.round <= each.round) start = post.round - 1
      }
      const label = say('discussion_round', each.round - start)
      const opening = each.posts.some((post: DiscussionPost) => post.kind === 'opening')
      const answers = each.posts.some((post: DiscussionPost) => post.kind === 'rebuttal')
      const what = opening ? say('independent_answers') : answers ? say('mutual_responses') : ''
      blocks.push(line(`round:${each.round}`, what.length > 0 ? `${label} · ${what}` : label))
    }
    for (const post of leading(each.posts.filter((one: DiscussionPost) => !one.topic), (one: DiscussionPost) => one.kind === 'opening')) {
      if (post.kind === 'summary') blocks.push(line(`end:${post.id}`, say('discussion_ended', memberNamed(discussion, post.memberId ?? discussion.chairId))))
      blocks.push(said(discussion, post))
    }
  }
  return blocks
}

function review(discussion: Discussion, posts: DiscussionPost[]): DiscussionBlock[] {
  const blocks: DiscussionBlock[] = []
  for (const each of byRound(posts)) {
    const at = reviewRound(Math.max(each.round, 1))
    const alone = at.stage === 'review'
    const label = reviewStage(at.stage, at.version)
    if (each.round > 0) blocks.push(line(`round:${each.round}`, alone ? `${label} · ${say('reviewed_alone')}` : label))
    for (const post of leading(each.posts, (one: DiscussionPost) => alone && one.stage === 'review')) {
      if (post.stage === 'final') {
        blocks.push(line(`end:${post.id}`, post.verdict === 'pass' ? say('all_passed_final', post.version ?? 1) : say('final_without_pass', post.version ?? 1)))
      }
      blocks.push(said(discussion, post))
    }
  }
  return blocks
}

function research(discussion: Discussion, posts: DiscussionPost[]): DiscussionBlock[] {
  const blocks: DiscussionBlock[] = []
  for (const each of byRound(posts)) {
    const stage = researchRound(Math.max(each.round, 1))
    const alone = stage === 'research'
    if (each.round > 0) blocks.push(line(`round:${each.round}`, alone ? `${researchStage(stage)} · ${say('reviewed_alone')}` : researchStage(stage)))
    for (const post of leading(each.posts, (one: DiscussionPost) => alone && one.stage === 'research')) blocks.push(said(discussion, post))
  }
  return blocks
}

export function discussionBlocks(discussion: Discussion, posts: DiscussionPost[], deliveries: DiscussionDelivery[]): DiscussionBlock[] {
  const topic: DiscussionBlock = { key: 'topic', kind: 'topic', text: '', post: null, delivery: null }
  const blocks = discussion.format === 'free' ? posts.map((post: DiscussionPost) => said(discussion, post))
    : discussion.format === 'review' ? review(discussion, posts)
    : discussion.format === 'research' ? research(discussion, posts) : roundtable(discussion, posts)
  return [topic].concat(blocks, deliveries.map((delivery: DiscussionDelivery): DiscussionBlock => (
    { key: `sent:${delivery.ref}`, kind: 'delivery', text: '', post: null, delivery: delivery }
  )))
}

// A post that ends a discussion, in a card of its own and always open.
export function closingPost(post: DiscussionPost): boolean {
  return post.kind === 'summary' && post.state === 'done'
}

// What a closing post is, as its card's tag; '' for any other.
export function closingTitle(discussion: Discussion, post: DiscussionPost): string {
  if (!closingPost(post)) return ''
  if (discussion.format === 'research') return say('research_report_title')
  if (discussion.format !== 'review') return say('discussion_summary')
  return post.verdict === 'pass' ? say('passed_all', discussion.members.length - 1) : say('not_passed_all')
}

export interface FailedPost {
  reason: string
  detail: string
}

// Why a member's post failed: the reason in words, and what its agent said, kept on the lines after
// the code.
export function failedPost(error: string | null): FailedPost {
  const lines = (error ?? '').split('\n')
  return { reason: reasonWords(lines[0]), detail: lines.slice(1).join('\n').trim() }
}

function reasonWords(code: string): string {
  switch (code) {
    case '': return say('unknown_reason')
    case 'interrupted': return say('post_reason_interrupted')
    case 'agent-lost': return say('post_reason_lost')
    case 'no-reply': return say('post_reason_no_reply')
    case 'chat-start-failed':
    case 'chat-start-timeout':
    case 'chat-session-lost': return say('post_reason_start')
    default: return code
  }
}
