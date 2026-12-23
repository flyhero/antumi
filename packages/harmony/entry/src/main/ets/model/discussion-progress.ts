import { conversationAsking, conversationWaiting } from './conversation'
import type { Conversation } from './conversation'
import { discussionRunning, researchRound, researchSteps, reviewRound, reviewSteps } from './discussion'
import type { Discussion, DiscussionMember, DiscussionPost, FormatStep } from './discussion'
import { say } from './words'

// Where a group chat stands, in the words its list row, its title, its member strip and its step
// line show, as the Android app's discussion-progress.ts.

export function formatName(format: string): string {
  if (format === 'review') return say('format_review')
  if (format === 'research') return say('format_research')
  return format === 'free' ? say('format_free') : say('format_roundtable')
}

function doneWord(format: string): string {
  if (format === 'review') return say('review_done')
  return format === 'research' ? say('research_done') : say('discussion_summarized')
}

function reviewPlace(discussion: Discussion): string {
  if (discussion.step === 'summary') return say('review_finishing')
  const at = reviewRound(Math.max(discussion.round, 1))
  if (at.stage === 'draft') return say('review_drafting')
  return at.stage === 'review' ? say('review_reviewing', at.version) : say('review_revising', at.version)
}

function researchPlace(round: number): string {
  const stage = researchRound(Math.max(round, 1))
  if (stage === 'split') return say('research_splitting')
  return stage === 'research' ? say('research_researching') : say('research_reporting')
}

export function discussionProgress(discussion: Discussion): string {
  const state = discussion.state
  // A free chat has no rounds and no end: members are answering, or it waits for the user.
  if (discussion.format === 'free') {
    if (!discussionRunning(discussion)) return say('free_idle')
    return discussion.step === 'summary' ? say('free_summing') : say('free_answering')
  }
  if (state === 'done') return doneWord(discussion.format)
  let where = ''
  if (discussion.format === 'review') where = reviewPlace(discussion)
  else if (discussion.format === 'research') where = researchPlace(discussion.round)
  else if (discussion.step === 'summary') where = say('discussion_summary')
  else if (discussion.round > discussion.topicStart) {
    // Rounds count from the topic now discussed.
    where = say('discussion_round_of', discussion.round - discussion.topicStart, Math.max(discussion.round, discussion.lastRound) - discussion.topicStart)
  } else where = say('discussion_preparing')
  if (state === 'running') return where
  return `${where} · ${state === 'pausing' ? say('discussion_pausing') : say('discussion_paused')}`
}

export function memberNames(members: DiscussionMember[]): string {
  return members.map((member: DiscussionMember) => member.name).join('、')
}

export function memberNamed(discussion: Discussion, id: string | null): string {
  const member = discussion.members.concat(discussion.formerMembers).find((each: DiscussionMember) => each.id === id)
  return member !== undefined ? member.name : say('removed_member')
}

// The members' own conversations that wait on the user, in the order the members sit.
export function discussionRequests(discussion: Discussion, conversations: Map<string, Conversation>): Conversation[] {
  const out: Conversation[] = []
  for (const member of discussion.members) {
    const conversation = conversations.get(member.conversationId)
    if (conversation !== undefined && (conversationWaiting(conversation) || conversationAsking(conversation))) out.push(conversation)
  }
  return out
}

// The members that wait on the user, by either way the phone is told: the group's word for a
// member, and the member's own conversation.
export function waitingMembers(discussion: Discussion, conversations: Map<string, Conversation>): DiscussionMember[] {
  if (discussion.archivedAt !== null) return []
  const asking = discussionRequests(discussion, conversations).map((conversation: Conversation) => conversation.id)
  return discussion.members.filter((member: DiscussionMember) => member.status === 'awaiting' || asking.indexOf(member.conversationId) >= 0)
}

// waiting, running, done or idle, as conversation-rows.ts names a conversation's; requests: how many
// of its members' conversations wait on the user.
export function discussionStatus(discussion: Discussion, requests: number): string {
  if (requests > 0 || discussion.members.some((member: DiscussionMember) => member.status === 'awaiting')) return 'waiting'
  // A member the user named answers in a group that is otherwise paused or done.
  if (discussionRunning(discussion) || discussion.members.some((member: DiscussionMember) => member.status === 'working')) return 'running'
  return discussion.state === 'done' && discussion.format !== 'free' ? 'done' : 'idle'
}

export interface DiscussionLine {
  // The state word, in its status colour; '' for none.
  word: string
  text: string
}

// A list row's second line. request: the first of the members' requests, asks: what it asks.
export function discussionLine(discussion: Discussion, request: Conversation | null, asks: string, status: string): DiscussionLine {
  if (status === 'waiting') {
    const question = request !== null && request.request !== null && request.request.kind === 'question'
    const word = question ? say('asks_you') : say('needs_approval')
    if (request === null) return { word: word, text: memberNames(discussion.members.filter((member: DiscussionMember) => member.status === 'awaiting')) }
    const member = discussion.members.find((each: DiscussionMember) => each.conversationId === request.id)
    return { word: word, text: member !== undefined ? say('group_member_said', member.name, asks) : asks }
  }
  if (status === 'running') {
    const working = discussion.members.filter((member: DiscussionMember) => member.status === 'working')
    const parts: string[] = []
    if (discussionRunning(discussion)) parts.push(discussionProgress(discussion))
    if (working.length > 0) parts.push(say('speaking_names', memberNames(working)))
    return { word: say('discussing'), text: parts.join(' · ') }
  }
  const said = lastPostLine(discussion)
  if (status === 'done') return { word: doneWord(discussion.format), text: said }
  if (discussion.format === 'free') return { word: '', text: said.length > 0 ? said : say('free_idle') }
  return { word: say('discussion_paused'), text: said.length > 0 ? said : discussionProgress(discussion) }
}

// What was last said, led by who said it; a summary needs no name, being the group's.
function lastPostLine(discussion: Discussion): string {
  const last = discussion.lastPost
  if (last === null || last.text.length === 0) return ''
  if (last.memberId === null) return say('group_member_said', say('you'), last.text)
  if (discussion.state === 'done' && discussion.format !== 'free' && last.memberId === discussion.chairId) return last.text
  return say('group_member_said', memberNamed(discussion, last.memberId), last.text)
}

// What a member is called for its part, '' for none; a free chat has none.
export function memberSeat(discussion: Discussion, memberId: string): string {
  const chair = memberId === discussion.chairId
  if (discussion.format === 'free') return ''
  if (discussion.format === 'review') return chair ? say('seat_author') : say('seat_reviewer')
  if (discussion.format === 'research') return chair ? say('seat_chair') : say('seat_researcher')
  return chair ? say('seat_chair') : ''
}

// Who has spoken in the round now under way, for the strip to tell from those yet to.
export function spokenMembers(discussion: Discussion, posts: DiscussionPost[]): string[] {
  if (discussion.format === 'free' || !discussionRunning(discussion)) return []
  const out: string[] = []
  for (const post of posts) {
    if (post.memberId !== null && post.round === discussion.round && post.state === 'done' && out.indexOf(post.memberId) < 0) out.push(post.memberId)
  }
  return out
}

export function memberStatusText(member: DiscussionMember, spoken: string[]): string {
  if (member.status === 'working') return say('speaking')
  if (member.status === 'awaiting') return say('needs_approval')
  return spoken.indexOf(member.id) >= 0 ? say('spoken') : say('state_idle')
}

export interface StepMark {
  key: string
  label: string
  // '' for none
  note: string
  // done, current, failed or todo
  state: string
}

export function reviewStage(stage: string, version: number): string {
  if (stage === 'draft') return say('stage_draft', version)
  if (stage === 'review') return say('stage_review', version)
  return stage === 'revise' ? say('stage_revise', version) : say('stage_final', version)
}

export function researchStage(stage: string): string {
  if (stage === 'split') return say('research_split')
  return stage === 'research' ? say('research_look') : say('research_report')
}

function reviewStepNote(step: FormatStep): string {
  if (step.stage === 'final') return step.verdict === 'change' ? say('not_passed_all') : ''
  if (step.stage !== 'review' || step.state === 'todo') return ''
  if (step.state !== 'done') return `${step.done}/${step.total}`
  return step.verdict === 'pass' ? say('passed_count', step.done, step.total) : say('change_count', step.total - step.done, step.total)
}

// The steps a review or research has taken and what is left; none for the other formats.
export function discussionSteps(discussion: Discussion, posts: DiscussionPost[]): StepMark[] {
  if (discussion.format === 'review') {
    return reviewSteps(discussion, posts).map((step: FormatStep, index: number): StepMark => ({
      key: `${step.stage}:${step.version}:${index}`, label: step.stage === 'final' && step.version === 0 ? say('stage_final_todo') : reviewStage(step.stage, step.version),
      note: reviewStepNote(step), state: step.state
    }))
  }
  if (discussion.format === 'research') {
    return researchSteps(discussion, posts).map((step: FormatStep): StepMark => ({
      key: step.stage, label: researchStage(step.stage), note: step.stage === 'research' && step.state !== 'todo' ? `${step.done}/${step.total}` : '', state: step.state
    }))
  }
  return []
}
