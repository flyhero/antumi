import { discussionActionOpen, discussionRunning, mentionsOpen } from './discussion'
import type { Discussion, DiscussionMember } from './discussion'
import { mentionedMembers } from './discussion-mentions'
import { memberNames } from './discussion-progress'
import { say } from './words'

// What the user can do to a group chat from its page now, as the Android app's
// discussion-controls.ts: which are open is the protocol's to say, the words follow the format.

export interface DiscussionControl {
  action: string
  label: string
}

function controlLabel(format: string, action: string): string {
  if (action === 'pause') return say('discussion_pause')
  if (action === 'resume') return say('discussion_resume')
  if (action === 'nextRound') return format === 'review' ? say('review_again') : say('discussion_next_round')
  if (format === 'review') return say('review_conclude')
  return format === 'research' ? say('research_conclude') : say('discussion_conclude')
}

// The chips over the composer; stopping is the composer's own button.
export function discussionControls(discussion: Discussion): DiscussionControl[] {
  return ['pause', 'resume', 'nextRound', 'conclude'].filter((action: string) => discussionActionOpen(discussion, action))
    .map((action: string): DiscussionControl => ({ action: action, label: controlLabel(discussion.format, action) }))
}

// Why what is written cannot be sent as it names members; '' where it can.
export function mentionBlock(discussion: Discussion, text: string): string {
  const named = mentionedMembers(text, discussion.members)
  if (named.length === 0) return ''
  if (!mentionsOpen(discussion)) return say('names_wait_for_step')
  const busy = discussion.members.filter((member: DiscussionMember) => named.indexOf(member.id) >= 0 && member.status !== 'idle')
  return busy.length > 0 ? say('member_still_speaking', memberNames(busy)) : ''
}

export function composerPlaceholder(discussion: Discussion): string {
  const running = discussionRunning(discussion)
  if (discussion.format === 'free') return say('free_placeholder')
  if (discussion.format === 'review') return running ? say('step_placeholder_running') : say('review_placeholder_stopped')
  if (discussion.format === 'research') return running ? say('step_placeholder_running') : say('research_placeholder_stopped')
  return running ? say('discussion_placeholder_running') : say('discussion_placeholder_stopped')
}
