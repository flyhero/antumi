import { checkDiscussionAction, checkDiscussionMention, mentionedMembers, type Discussion, type DiscussionAction } from '@antumi/protocol'
import { discussionRunning, memberNames } from './discussion-progress'
import { t } from './i18n'

// What the user can do to a group chat from its page now. Which actions are open, and whether
// members can be named, is the protocol's to say; the words follow the format.

export type DiscussionControl = { action: DiscussionAction; label: string }

const CONTROLS = ['pause', 'resume', 'nextRound', 'conclude'] as const satisfies readonly DiscussionAction[]

function controlLabel(format: Discussion['format'], action: typeof CONTROLS[number]): string {
  switch (action) {
    case 'pause': return t('discussionPause')
    case 'resume': return t('discussionResume')
    case 'nextRound': return t(format === 'review' ? 'reviewAgain' : 'discussionNextRound')
    case 'conclude': return t(format === 'review' ? 'reviewConclude' : format === 'research' ? 'researchConclude' : 'discussionConclude')
  }
}

// The chips over the composer; stopping is the composer's own button.
export function discussionControls(discussion: Pick<Discussion, 'state' | 'step' | 'format'>): DiscussionControl[] {
  return CONTROLS.filter((action) => checkDiscussionAction(discussion, action) === null).map((action) => ({ action, label: controlLabel(discussion.format, action) }))
}

export function canStop(discussion: Pick<Discussion, 'state' | 'step' | 'format'>): boolean {
  return checkDiscussionAction(discussion, 'stop') === null
}

// Why what is written cannot be sent as it names members; null where it can.
export function mentionBlock(discussion: Pick<Discussion, 'state' | 'format' | 'members'>, text: string): string | null {
  const named = new Set(mentionedMembers(text, discussion.members))
  if (named.size === 0) return null
  if (checkDiscussionMention(discussion)) return t('namesWaitForStep')
  const busy = discussion.members.filter((member) => named.has(member.id) && member.status !== 'idle')
  return busy.length > 0 ? t('memberStillSpeaking', { names: memberNames(busy) }) : null
}

export function composerPlaceholder(discussion: Pick<Discussion, 'state' | 'format'>): string {
  const running = discussionRunning(discussion)
  switch (discussion.format) {
    case 'free': return t('freePlaceholder')
    case 'review': return t(running ? 'stepPlaceholderRunning' : 'reviewPlaceholderStopped')
    case 'research': return t(running ? 'stepPlaceholderRunning' : 'researchPlaceholderStopped')
    default: return t(running ? 'discussionPlaceholderRunning' : 'discussionPlaceholderStopped')
  }
}

// A name put where the @ being typed stands (from..to), or at the caret, apart from the words
// around it so it reads as one.
export function placeMention(text: string, from: number, to: number, name: string): { text: string; caret: number } {
  const before = text.slice(0, from)
  const after = text.slice(to)
  const tag = `${before && !/\s$/.test(before) ? ' ' : ''}@${name}${/^\s/.test(after) ? '' : ' '}`
  return { text: before + tag + after, caret: before.length + tag.length + (/^\s/.test(after) ? 1 : 0) }
}
