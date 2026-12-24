import {
  researchRound, researchSteps, reviewRound, reviewSteps,
  type Conversation, type Discussion, type DiscussionFormat, type DiscussionMember, type DiscussionPost, type ReviewStep
} from '@antumi/protocol'
import type { ConversationStatus } from './conversation-rows'
import { t } from './i18n'
import { waitsOnUser } from './waiting-items'

// Where a group chat stands, in the words its list row, its bar, its member strip and its step line
// show, the same as the desktop's.

export function formatName(format: DiscussionFormat): string {
  switch (format) {
    case 'review': return t('formatReview')
    case 'research': return t('formatResearch')
    case 'free': return t('formatFree')
    default: return t('formatRoundtable')
  }
}

// Turns are out, or about to go.
export function discussionRunning(discussion: Pick<Discussion, 'state'>): boolean {
  return discussion.state === 'running' || discussion.state === 'pausing'
}

type Standing = Pick<Discussion, 'format' | 'state' | 'step' | 'round' | 'lastRound' | 'topicStart'>

export function discussionProgress(discussion: Standing): string {
  const { format, state, step, round, lastRound, topicStart } = discussion
  // A free chat has no rounds and no end: members are answering, or it waits for the user.
  if (format === 'free') return !discussionRunning(discussion) ? t('freeIdle') : t(step === 'summary' ? 'freeSumming' : 'freeAnswering')
  if (state === 'done') return doneWord(format)
  const where = format === 'review' ? reviewPlace(round, step)
    : format === 'research' ? researchPlace(round)
    : step === 'summary' ? t('discussionSummary')
    // Rounds count from the topic now discussed.
    : round > topicStart ? t('discussionRoundOf', { round: round - topicStart, total: Math.max(round, lastRound) - topicStart })
    : t('discussionPreparing')
  return state === 'running' ? where : `${where} · ${t(state === 'pausing' ? 'discussionPausing' : 'discussionPaused')}`
}

function doneWord(format: DiscussionFormat): string {
  return t(format === 'review' ? 'reviewDone' : format === 'research' ? 'researchDone' : 'discussionSummarized')
}

function reviewPlace(round: number, step: Discussion['step']): string {
  if (step === 'summary') return t('reviewFinishing')
  const { stage, version } = reviewRound(Math.max(round, 1))
  return stage === 'draft' ? t('reviewDrafting') : t(stage === 'review' ? 'reviewReviewing' : 'reviewRevising', { version })
}

function researchPlace(round: number): string {
  const stage = researchRound(Math.max(round, 1))
  return t(stage === 'split' ? 'researchSplitting' : stage === 'research' ? 'researchResearching' : 'researchReporting')
}

export function memberNames(members: readonly Pick<DiscussionMember, 'name'>[]): string {
  return members.map((member) => member.name).join(t('nameSeparator'))
}

// The members' own conversations that wait on the user, in the order the members sit.
export function discussionRequests(discussion: Pick<Discussion, 'members'>, conversations: Readonly<Record<string, Conversation>>): Conversation[] {
  return discussion.members.flatMap((member) => {
    const conversation = conversations[member.conversationId]
    return conversation && waitsOnUser(conversation) ? [conversation] : []
  })
}

// requests: how many of its members' conversations wait on the user. A member can also be told as
// waiting before its conversation is.
export function discussionStatus(discussion: Pick<Discussion, 'state' | 'format' | 'members'>, requests: number): ConversationStatus {
  if (requests > 0 || discussion.members.some((member) => member.status === 'awaiting')) return 'waiting'
  // A member the user named answers in a group that is otherwise paused or done.
  if (discussionRunning(discussion) || discussion.members.some((member) => member.status === 'working')) return 'running'
  return discussion.state === 'done' && discussion.format !== 'free' ? 'done' : 'idle'
}

// A list row's second line: the state word, in its status colour, and what follows it.
// request: the first of the members' requests, asked in full words by the caller.
export function discussionLine(discussion: Discussion, request: { conversation: Conversation; text: string } | null, status: ConversationStatus): { word: string | null; text: string } {
  if (status === 'waiting') {
    const asking = request?.conversation.chat?.request?.kind === 'question'
    const member = request ? discussion.members.find((each) => each.conversationId === request.conversation.id) : undefined
    const waiting = memberNames(discussion.members.filter((each) => each.status === 'awaiting'))
    return { word: t(asking ? 'asksYou' : 'needsApproval'), text: request ? (member ? t('groupMemberSaid', { name: member.name, text: request.text }) : request.text) : waiting }
  }
  if (status === 'running') {
    const working = discussion.members.filter((member) => member.status === 'working')
    return { word: t('discussing'), text: [
      discussionRunning(discussion) ? discussionProgress(discussion) : null,
      working.length > 0 ? t('speakingNames', { names: memberNames(working) }) : null
    ].filter(Boolean).join(' · ') }
  }
  const said = lastPostLine(discussion)
  if (status === 'done') return { word: doneWord(discussion.format), text: said }
  if (discussion.format === 'free') return { word: null, text: said || t('freeIdle') }
  return { word: t('discussionPaused'), text: said || discussionProgress(discussion) }
}

// What was last said, led by who said it; a summary needs no name, being the group's.
function lastPostLine({ lastPost, members, formerMembers, state, format, chairId }: Discussion): string {
  if (!lastPost?.text) return ''
  const { memberId, text } = lastPost
  if (memberId === null) return t('groupMemberSaid', { name: t('you'), text })
  if (state === 'done' && format !== 'free' && memberId === chairId) return text
  const member = members.find((each) => each.id === memberId) ?? formerMembers.find((each) => each.id === memberId)
  return t('groupMemberSaid', { name: member?.name ?? t('removedMember'), text })
}

// What a member is called for its part; a free chat has none.
export function memberSeat(discussion: Pick<Discussion, 'format' | 'chairId'>, memberId: string): string | null {
  const chair = memberId === discussion.chairId
  switch (discussion.format) {
    case 'free': return null
    case 'review': return t(chair ? 'seatAuthor' : 'seatReviewer')
    case 'research': return t(chair ? 'seatChair' : 'seatResearcher')
    default: return chair ? t('seatChair') : null
  }
}

// Who has spoken in the round now under way, for the strip to tell from those yet to.
export function spokenMembers(discussion: Pick<Discussion, 'state' | 'format' | 'round'>, posts: readonly DiscussionPost[]): ReadonlySet<string> {
  if (discussion.format === 'free' || !discussionRunning(discussion)) return new Set()
  return new Set(posts.flatMap((post) => post.memberId && post.round === discussion.round && post.state === 'done' ? [post.memberId] : []))
}

export function memberStatusText(member: Pick<DiscussionMember, 'id' | 'status'>, spoken: ReadonlySet<string>): string {
  return t(member.status === 'working' ? 'speaking' : member.status === 'awaiting' ? 'needsApproval' : spoken.has(member.id) ? 'spoken' : 'stateIdle')
}

export type StepMark = { key: string; label: string; note: string | null; state: 'done' | 'current' | 'failed' | 'todo' }

// The steps a review or research has taken and what is left; nothing for the other formats.
export function discussionSteps(discussion: Pick<Discussion, 'format' | 'members' | 'chairId' | 'state'>, posts: readonly DiscussionPost[]): StepMark[] {
  if (discussion.format === 'review') {
    return reviewSteps(discussion, posts).map((step, index) => ({ key: `${step.stage}:${step.version}:${index}`, label: reviewStepLabel(step), note: reviewStepNote(step), state: step.state }))
  }
  if (discussion.format === 'research') {
    return researchSteps(discussion, posts).map(({ stage, state, done, total }) => ({
      key: stage, label: researchStage(stage), note: stage === 'research' && state !== 'todo' ? `${done}/${total}` : null, state
    }))
  }
  return []
}

export function reviewStage(stage: 'draft' | 'review' | 'revise' | 'final', version: number): string {
  return t(stage === 'draft' ? 'stageDraft' : stage === 'review' ? 'stageReview' : stage === 'revise' ? 'stageRevise' : 'stageFinal', { version })
}

export function researchStage(stage: 'split' | 'research' | 'report'): string {
  return t(stage === 'split' ? 'researchSplit' : stage === 'research' ? 'researchLook' : 'researchReport')
}

function reviewStepLabel({ stage, version }: ReviewStep): string {
  return stage === 'final' && version === 0 ? t('stageFinalTodo') : reviewStage(stage, version)
}

function reviewStepNote({ stage, state, verdict, passed, total }: ReviewStep): string | null {
  if (stage === 'final') return verdict === 'change' ? t('notPassedAll') : null
  if (stage !== 'review' || state === 'todo') return null
  if (state !== 'done') return `${passed}/${total}`
  return verdict === 'pass' ? t('passedCount', { passed, total }) : t('changeCount', { count: total - passed, total })
}
