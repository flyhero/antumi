import { describe, expect, it } from 'vitest'
import { Discussion, DiscussionPost } from '@antumi/protocol'
import { closingPost, discussionBlocks, failedPost } from './discussion-blocks'
import { canStop, discussionControls, mentionBlock, placeMention } from './discussion-controls'
import { withoutDelivered, type DiscussionDelivery } from './discussion-deliveries'
import { discussionSteps, memberSeat, spokenMembers } from './discussion-progress'
import { t } from './i18n'
import { textPages } from './text-pages'

const ANN = crypto.randomUUID(), BO = crypto.randomUUID(), CY = crypto.randomUUID()
const member = (id: string, name: string, status = 'idle') => ({ id, agent: 'claude', name, role: '', model: null, effort: null, conversationId: crypto.randomUUID(), status })

function group(changes: Record<string, unknown> = {}): Discussion {
  return Discussion.parse({
    id: crypto.randomUUID(), title: 'Login', topic: 'Which way in?', projectPaths: [], members: [member(ANN, 'Ann'), member(BO, 'Bo'), member(CY, 'Cy')], chairId: ANN,
    maxRounds: 3, anonymous: false, state: 'running', step: 'round', round: 1, lastRound: 3, pinnedAt: null, createdAt: 1, updatedAt: 1, ...changes
  })
}

let sequence = 0
const post = (changes: Record<string, unknown>): DiscussionPost => DiscussionPost.parse({
  id: crypto.randomUUID(), discussionId: crypto.randomUUID(), sequence: ++sequence, round: 1, memberId: ANN, kind: 'opening', text: 'words', mentions: [],
  state: 'done', error: null, createdAt: 1, updatedAt: 1, ...changes
})
const said = (text: string, changes: Record<string, unknown> = {}) => post({ memberId: null, kind: 'user', text, ...changes })

// Each block as its line's words, or its post's.
const read = (discussion: Discussion, posts: DiscussionPost[], deliveries: DiscussionDelivery[] = []) =>
  discussionBlocks(discussion, posts, deliveries).map((block) => block.kind === 'topic' ? 'topic' : block.kind === 'line' ? `-- ${block.text}` : block.kind === 'delivery' ? `> ${block.delivery.text}` : block.post.text)

const sending = (text: string): DiscussionDelivery =>
  ({ ref: crypto.randomUUID(), text, images: [], mentions: [], at: 1, phase: 'sending', error: null, uncertain: false })

describe('the posts of a group chat', () => {
  it('tells a round table by its rounds, and starts them over on a new topic', () => {
    const posts = [
      post({ text: 'a1' }), said('note'), post({ memberId: BO, text: 'b1' }),
      post({ round: 2, kind: 'rebuttal', text: 'a2' }), post({ round: 2, kind: 'summary', text: 'sum' }),
      said('Next: logout', { round: 3, topic: true }), post({ round: 3, text: 'a3' })
    ]
    expect(read(group(), posts)).toEqual([
      'topic', `-- ${t('discussionRound', { round: 1 })} · ${t('independentAnswers')}`, 'a1', 'b1', 'note',
      `-- ${t('discussionRound', { round: 2 })} · ${t('mutualResponses')}`, 'a2', `-- ${t('discussionEnded', { name: 'Ann' })}`, 'sum',
      `-- ${t('discussionNewTopic')}`, 'Next: logout', `-- ${t('discussionRound', { round: 1 })} · ${t('independentAnswers')}`, 'a3'
    ])
  })

  it('tells a review by its drafts', () => {
    const posts = [
      post({ stage: 'draft', version: 1, text: 'v1' }), post({ round: 2, memberId: BO, stage: 'review', version: 1, verdict: 'pass', text: 'fine' }),
      post({ round: 2, kind: 'summary', stage: 'final', version: 1, verdict: 'pass', text: 'final' })
    ]
    expect(read(group({ format: 'review' }), posts)).toEqual([
      'topic', `-- ${t('stageDraft', { version: 1 })}`, 'v1', `-- ${t('stageReview', { version: 1 })} · ${t('reviewedAlone')}`, 'fine', `-- ${t('allPassedFinal', { version: 1 })}`, 'final'
    ])
  })

  it('tells research by its steps', () => {
    const posts = [post({ stage: 'split', text: 'parts' }), post({ round: 2, memberId: BO, stage: 'research', text: 'found' }), post({ round: 3, kind: 'summary', stage: 'final', text: 'report' })]
    expect(read(group({ format: 'research' }), posts)).toEqual([
      'topic', `-- ${t('researchSplit')}`, 'parts', `-- ${t('researchLook')} · ${t('reviewedAlone')}`, 'found', `-- ${t('researchReport')}`, 'report'
    ])
  })

  it('tells a free chat as it came, a skip in one line and a member gone by name', () => {
    const gone = crypto.randomUUID()
    const discussion = group({ format: 'free', formerMembers: [member(gone, 'Gus')] })
    const posts = [said('Sync or offline?'), post({ memberId: BO, text: 'sync' }), post({ memberId: gone, skipped: true, text: '' }), post({ memberId: null, kind: 'notice', text: 'Cy joined' })]
    expect(read(discussion, posts)).toEqual(['topic', 'Sync or offline?', 'sync', `-- ${t('memberSkipped', { name: 'Gus' })}`, '-- Cy joined'])
  })

  it('ends with what is on its way, and keys every row once', () => {
    const discussion = group({ format: 'free' })
    const blocks = discussionBlocks(discussion, [said('one')], [sending('two')])
    expect(read(discussion, [said('one')], [sending('two')]).at(-1)).toBe('> two')
    expect(new Set(blocks.map((block) => block.key)).size).toBe(blocks.length)
  })

  it('knows a closing post and why one failed', () => {
    expect(closingPost(post({ kind: 'summary' }))).toBe(true)
    expect(closingPost(post({ kind: 'summary', state: 'pending' }))).toBe(false)
    expect(failedPost('interrupted')).toEqual({ reason: t('postReasonInterrupted'), detail: '' })
    expect(failedPost('agent-lost\nsegfault\nat 1')).toEqual({ reason: t('postReasonLost'), detail: 'segfault\nat 1' })
    expect(failedPost('Rate limited')).toEqual({ reason: 'Rate limited', detail: '' })
    expect(failedPost(null).reason).toBe(t('unknownReason'))
  })
})

describe('members and steps', () => {
  it('seats them by the format', () => {
    const seats = (format: string) => [ANN, BO].map((id) => memberSeat(group({ format }), id))
    expect(seats('roundtable')).toEqual([t('seatChair'), null])
    expect(seats('review')).toEqual([t('seatAuthor'), t('seatReviewer')])
    expect(seats('research')).toEqual([t('seatChair'), t('seatResearcher')])
    expect(seats('free')).toEqual([null, null])
  })

  it('tells who has spoken this round', () => {
    const posts = [post({ round: 1, memberId: CY }), post({ round: 2, memberId: ANN }), post({ round: 2, memberId: BO, state: 'pending' })]
    expect([...spokenMembers(group({ round: 2 }), posts)]).toEqual([ANN])
    expect(spokenMembers(group({ round: 2, state: 'done' }), posts).size).toBe(0)
  })

  it('lines up the steps of a review and of research, and none for the rest', () => {
    const review = discussionSteps(group({ format: 'review' }), [
      post({ stage: 'draft' }), post({ round: 2, memberId: BO, stage: 'review', verdict: 'pass' }), post({ round: 2, memberId: CY, stage: 'review', state: 'pending' })
    ])
    expect(review.map(({ label, note, state }) => [label, note, state])).toEqual([
      [t('stageDraft', { version: 1 }), null, 'done'], [t('stageReview', { version: 1 }), '1/2', 'current'], [t('stageFinalTodo'), null, 'todo']
    ])
    const research = discussionSteps(group({ format: 'research' }), [post({ stage: 'split' }), post({ round: 2, memberId: BO, stage: 'research' }), post({ round: 2, memberId: CY, stage: 'research', state: 'failed' })])
    expect(research.map(({ note, state }) => [note, state])).toEqual([[null, 'done'], ['1/2', 'failed'], [null, 'todo']])
    expect(discussionSteps(group(), [])).toEqual([])
  })
})

describe('what the user can do', () => {
  const labels = (changes: Record<string, unknown>) => discussionControls(group(changes)).map((control) => control.label)

  it('offers what the state allows, in the words of the format', () => {
    expect(labels({})).toEqual([t('discussionPause'), t('discussionConclude')])
    expect(labels({ state: 'pausing' })).toEqual([t('discussionResume'), t('discussionConclude')])
    expect(labels({ state: 'paused' })).toEqual([t('discussionResume'), t('discussionNextRound'), t('discussionConclude')])
    expect(labels({ state: 'done' })).toEqual([t('discussionNextRound')])
    expect(labels({ step: 'summary' })).toEqual([])
    expect(labels({ format: 'review', state: 'paused' })).toEqual([t('discussionResume'), t('reviewAgain'), t('reviewConclude')])
    expect(labels({ format: 'research', state: 'paused' })).toEqual([t('discussionResume'), t('researchConclude')])
    expect(labels({ format: 'free' })).toEqual([])
    expect(labels({ format: 'free', state: 'paused' })).toEqual([])
  })

  it('stops while turns are out, in any format', () => {
    expect([group(), group({ format: 'free' }), group({ step: 'summary' })].map(canStop)).toEqual([true, true, true])
    expect(canStop(group({ state: 'paused' }))).toBe(false)
  })

  it('holds back a name while that member speaks, or a step runs', () => {
    const busy = { members: [member(ANN, 'Ann'), member(BO, 'Bo', 'working'), member(CY, 'Cy', 'awaiting')] }
    expect(mentionBlock(group(busy), 'hello')).toBeNull()
    expect(mentionBlock(group(busy), '@Ann why?')).toBeNull()
    expect(mentionBlock(group(busy), '@Bo @Ann why?')).toBe(t('memberStillSpeaking', { names: 'Bo' }))
    expect(mentionBlock(group(busy), '@everyone')).toBe(t('memberStillSpeaking', { names: ['Bo', 'Cy'].join(t('nameSeparator')) }))
    expect(mentionBlock(group({ format: 'review' }), '@Ann why?')).toBe(t('namesWaitForStep'))
    expect(mentionBlock(group({ format: 'review' }), 'a note')).toBeNull()
    expect(mentionBlock(group({ format: 'review', state: 'done' }), '@Ann why?')).toBeNull()
  })

  it('places a name for the @ typed, or apart from the words around the caret', () => {
    expect(placeMention('hi @B', 3, 5, 'Bo')).toEqual({ text: 'hi @Bo ', caret: 7 })
    expect(placeMention('hi', 2, 2, 'Bo')).toEqual({ text: 'hi @Bo ', caret: 6 + 1 })
    expect(placeMention('@B why', 0, 2, 'Bo')).toEqual({ text: '@Bo why', caret: 4 })
    expect(placeMention('', 0, 0, 'Bo')).toEqual({ text: '@Bo ', caret: 4 })
  })
})

describe('a message on its way', () => {
  it('goes once its own post is in, not one of the same words', () => {
    const first = sending('yes'), second = sending('yes')
    const own = said('yes', { ref: first.ref })
    expect(withoutDelivered([first, second], [said('yes'), said('yes', { ref: null })])).toEqual([first, second])
    expect(withoutDelivered([first, second], [own])).toEqual([second])
    expect(withoutDelivered([second], [own])).toEqual([second])
  })
})

describe('a long text in pages', () => {
  it('cuts at line ends and loses nothing but them', () => {
    expect(textPages('ab\ncd\nef', 5)).toEqual(['ab\ncd', 'ef'])
    expect(textPages('short', 5)).toEqual(['short'])
    expect(textPages('abcdefg', 3)).toEqual(['abc', 'def', 'g'])
    expect(textPages('ab😀cd', 3)).toEqual(['ab', '😀c', 'd'])
  })
})
