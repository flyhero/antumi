import { flagOf, numberOf, numberOrNull, recordOrNull, recordsOf, textOf, textOrNull, textsOf } from '../link/json'
import type { JsonValue } from '../link/json'
import type { ChatImage } from './chat'

// A group chat and what is said in it (packages/protocol/src/discussion.ts), read leniently, with
// the protocol's rules the phone asks before it offers something; the tests hold them to it.

export interface DiscussionMember {
  id: string
  // The saved agent it is, null for one set up in the group alone.
  profileId: string | null
  conversationId: string
  name: string
  agent: string
  model: string | null
  effort: string | null
  role: string
  // idle, working or awaiting (it waits on the user)
  status: string
  // Its place in the order members joined; null from an older core.
  position: number | null
}

export interface DiscussionTextFile {
  id: string
  name: string
}

export interface OpeningAttachments {
  postId: string
  images: ChatImage[]
  files: DiscussionTextFile[]
}

export interface LastPost {
  // null for the user
  memberId: string | null
  text: string
  createdAt: number
}

export interface Discussion {
  id: string
  title: string
  topic: string
  openingAttachments: OpeningAttachments | null
  // roundtable, review, research or free
  format: string
  projectPaths: string[]
  members: DiscussionMember[]
  formerMembers: DiscussionMember[]
  chairId: string
  anonymous: boolean
  // running, pausing, paused or done
  state: string
  // What the turns last sent out were: round or summary; null before any.
  step: string | null
  round: number
  lastRound: number
  topicStart: number
  archivedAt: number | null
  lastPost: LastPost | null
  workingSince: number | null
  updatedAt: number
}

export interface DiscussionPost {
  id: string
  sequence: number
  round: number
  // The member who said it; null for the user and for notices.
  memberId: string | null
  // opening, rebuttal, reply, summary, user or notice
  kind: string
  text: string
  images: ChatImage[]
  files: DiscussionTextFile[]
  // A user's post that moves the group on to a new topic.
  topic: boolean
  // pending, done or failed
  state: string
  skipped: boolean
  // draft, review, revise, final, split or research; null elsewhere
  stage: string | null
  version: number | null
  // pass or change
  verdict: string | null
  ref: string | null
  error: string | null
  createdAt: number
  updatedAt: number
}

const FORMATS: string[] = ['roundtable', 'review', 'research', 'free']

function oneOf(value: JsonValue | undefined, known: string[], fallback: string): string {
  const text = textOf(value, fallback)
  return known.indexOf(text) >= 0 ? text : fallback
}

function imagesOf(value: JsonValue | undefined): ChatImage[] {
  const out: ChatImage[] = []
  for (const record of recordsOf(value)) {
    const id = textOrNull(record['id'])
    if (id !== null) out.push({ id: id, width: numberOf(record['width'], 1), height: numberOf(record['height'], 1) })
  }
  return out
}

function filesOf(value: JsonValue | undefined): DiscussionTextFile[] {
  const out: DiscussionTextFile[] = []
  for (const record of recordsOf(value)) {
    const id = textOrNull(record['id'])
    const name = textOrNull(record['name'])
    if (id !== null && name !== null) out.push({ id: id, name: name })
  }
  return out
}

function membersOf(value: JsonValue | undefined): DiscussionMember[] {
  const out: DiscussionMember[] = []
  for (const record of recordsOf(value)) {
    const id = textOrNull(record['id'])
    const conversationId = textOrNull(record['conversationId'])
    if (id === null || conversationId === null) continue
    out.push({
      id: id, profileId: textOrNull(record['profileId']), conversationId: conversationId, name: textOf(record['name'], ''), agent: textOf(record['agent'], ''),
      model: textOrNull(record['model']), effort: textOrNull(record['effort']), role: textOf(record['role'], ''),
      status: oneOf(record['status'], ['idle', 'working', 'awaiting'], 'idle'), position: numberOrNull(record['position'])
    })
  }
  return out
}

// As the computer sends it, or as the phone's cache kept it: the names are the same. One of a
// format this app does not know is left out rather than misread.
export function parseDiscussion(value: JsonValue | undefined): Discussion | null {
  const record = recordOrNull(value)
  if (record === null) return null
  const id = textOrNull(record['id'])
  const format = textOf(record['format'], 'roundtable')
  if (id === null || id.length === 0 || FORMATS.indexOf(format) < 0) return null
  const opening = recordOrNull(record['openingAttachments'])
  const openingPost = opening === null ? null : textOrNull(opening['postId'])
  const last = recordOrNull(record['lastPost'])
  const step = textOrNull(record['step'])
  return {
    id: id,
    title: textOf(record['title'], ''),
    topic: textOf(record['topic'], ''),
    openingAttachments: opening === null || openingPost === null ? null : { postId: openingPost, images: imagesOf(opening['images']), files: filesOf(opening['files']) },
    format: format,
    projectPaths: textsOf(record['projectPaths']),
    members: membersOf(record['members']),
    formerMembers: membersOf(record['formerMembers']),
    chairId: textOf(record['chairId'], ''),
    anonymous: flagOf(record['anonymous']),
    state: oneOf(record['state'], ['running', 'pausing', 'paused', 'done'], 'paused'),
    step: step === 'round' || step === 'summary' ? step : null,
    round: numberOf(record['round'], 0),
    lastRound: numberOf(record['lastRound'], 0),
    topicStart: numberOf(record['topicStart'], 0),
    archivedAt: numberOrNull(record['archivedAt']),
    lastPost: last === null ? null : { memberId: textOrNull(last['memberId']), text: textOf(last['text'], ''), createdAt: numberOf(last['createdAt'], 0) },
    workingSince: numberOrNull(record['workingSince']),
    updatedAt: numberOf(record['updatedAt'], 0)
  }
}

export function parseDiscussions(value: JsonValue | undefined): Discussion[] {
  const out: Discussion[] = []
  if (!Array.isArray(value)) return out
  for (const each of value) {
    const discussion = parseDiscussion(each)
    if (discussion !== null) out.push(discussion)
  }
  return out
}

const STAGES: string[] = ['draft', 'review', 'revise', 'final', 'split', 'research']

export function parsePost(value: JsonValue | undefined): DiscussionPost | null {
  const record = recordOrNull(value)
  if (record === null) return null
  const id = textOrNull(record['id'])
  if (id === null) return null
  const stage = textOrNull(record['stage'])
  const verdict = textOrNull(record['verdict'])
  return {
    id: id,
    sequence: numberOf(record['sequence'], 0),
    round: numberOf(record['round'], 0),
    memberId: textOrNull(record['memberId']),
    kind: oneOf(record['kind'], ['opening', 'rebuttal', 'reply', 'summary', 'user', 'notice'], 'notice'),
    text: textOf(record['text'], ''),
    images: imagesOf(record['images']),
    files: filesOf(record['files']),
    topic: flagOf(record['topic']),
    state: oneOf(record['state'], ['pending', 'done', 'failed'], 'done'),
    skipped: flagOf(record['skipped']),
    stage: stage !== null && STAGES.indexOf(stage) >= 0 ? stage : null,
    version: numberOrNull(record['version']),
    verdict: verdict === 'pass' || verdict === 'change' ? verdict : null,
    ref: textOrNull(record['ref']),
    error: textOrNull(record['error']),
    createdAt: numberOf(record['createdAt'], 0),
    updatedAt: numberOf(record['updatedAt'], 0)
  }
}

export function parsePosts(value: JsonValue | undefined): DiscussionPost[] {
  const out: DiscussionPost[] = []
  if (!Array.isArray(value)) return out
  for (const each of value) {
    const post = parsePost(each)
    if (post !== null) out.push(post)
  }
  return out
}

// Newer revisions replace older ones by id; the list stays in sequence order.
export function mergePosts(known: DiscussionPost[], incoming: DiscussionPost[]): DiscussionPost[] {
  const byId = new Map<string, DiscussionPost>()
  for (const post of known) byId.set(post.id, post)
  for (const post of incoming) {
    const held = byId.get(post.id)
    if (held === undefined || held.updatedAt <= post.updatedAt) byId.set(post.id, post)
  }
  const out: DiscussionPost[] = []
  byId.forEach((post: DiscussionPost) => out.push(post))
  return out.sort((a: DiscussionPost, b: DiscussionPost) => a.sequence - b.sequence)
}

// Turns are out, or about to go.
export function discussionRunning(discussion: Discussion): boolean {
  return discussion.state === 'running' || discussion.state === 'pausing'
}

function busy(discussion: Discussion): boolean {
  return discussionRunning(discussion) || discussion.members.some((member: DiscussionMember) => member.status !== 'idle')
}

// Put away only once nothing is out.
export function canArchiveDiscussion(discussion: Discussion): boolean {
  return !busy(discussion)
}

// action: pause, resume, nextRound, conclude or stop, as protocol's checkDiscussionAction.
export function discussionActionOpen(discussion: Discussion, action: string): boolean {
  if (discussion.format === 'research' && action === 'nextRound') return false
  if (discussion.format === 'free' && action !== 'stop') return false
  const state = discussion.state
  const summing = discussion.step === 'summary' && discussionRunning(discussion)
  if (action === 'pause') return !summing && state === 'running'
  if (action === 'resume') return state === 'paused' || state === 'pausing'
  if (action === 'nextRound') return state === 'paused' || state === 'done'
  if (action === 'conclude') return state !== 'done' && !summing
  return discussionRunning(discussion)
}

// A reviewer or researcher answering midway would see what the others wrote alone: names wait.
export function mentionsOpen(discussion: Discussion): boolean {
  return !((discussion.format === 'review' || discussion.format === 'research') && busy(discussion))
}

// The letter a member goes by in the group, its code where the discussion is anonymous.
export function memberLetter(discussion: Discussion, memberId: string): string | null {
  const index = discussion.members.findIndex((member: DiscussionMember) => member.id === memberId)
  const member = index >= 0 ? discussion.members[index] : discussion.formerMembers.find((each: DiscussionMember) => each.id === memberId)
  if (member === undefined) return null
  return String.fromCharCode(65 + (member.position ?? index))
}

export interface ReviewRound {
  // draft, review or revise
  stage: string
  version: number
}

// The author writes in a review's odd rounds, the reviewers read in the even ones.
export function reviewRound(round: number): ReviewRound {
  return { stage: round % 2 === 0 ? 'review' : round === 1 ? 'draft' : 'revise', version: Math.ceil(round / 2) }
}

export function researchRound(round: number): string {
  return round <= 1 ? 'split' : round === 2 ? 'research' : 'report'
}

export interface FormatStep {
  // draft, review, revise or final; split, research or report
  stage: string
  version: number
  // done, current, failed or todo
  state: string
  // Reviewers that passed it, or members whose part is in.
  done: number
  total: number
  verdict: string | null
}

// Each member's latest post: one asked again in the same round counts by it.
function latestByMember(posts: DiscussionPost[]): DiscussionPost[] {
  const latest = new Map<string, DiscussionPost>()
  for (const post of posts) {
    if (post.memberId !== null) latest.set(post.memberId, post)
  }
  const out: DiscussionPost[] = []
  latest.forEach((post: DiscussionPost) => out.push(post))
  return out
}

function others(discussion: Discussion): number {
  return discussion.members.filter((member: DiscussionMember) => member.id !== discussion.chairId).length
}

export function researchSteps(discussion: Discussion, posts: DiscussionPost[]): FormatStep[] {
  return ['split', 'research', 'report'].map((stage: string): FormatStep => {
    const own = stage === 'report' ? 'final' : stage
    const answers = latestByMember(posts.filter((post: DiscussionPost) => post.stage === own))
    const total = stage === 'research' ? others(discussion) : 1
    const done = answers.filter((post: DiscussionPost) => post.state === 'done').length
    const state = answers.length === 0 ? 'todo' : answers.some((post: DiscussionPost) => post.state === 'pending') ? 'current' : done < total ? 'failed' : 'done'
    return { stage: stage, version: 0, state: state, done: done, total: total, verdict: null }
  })
}

export function reviewSteps(discussion: Discussion, posts: DiscussionPost[]): FormatStep[] {
  const rounds: number[] = []
  for (const post of posts) {
    if ((post.stage === 'draft' || post.stage === 'review' || post.stage === 'revise') && rounds.indexOf(post.round) < 0) rounds.push(post.round)
  }
  rounds.sort((a: number, b: number) => a - b)
  const steps = rounds.map((round: number): FormatStep => {
    const at = reviewRound(round)
    const answers = latestByMember(posts.filter((post: DiscussionPost) => post.round === round && post.stage === at.stage))
    const done = answers.filter((post: DiscussionPost) => post.state === 'done')
    const total = at.stage === 'review' ? others(discussion) : 1
    const state = answers.some((post: DiscussionPost) => post.state === 'pending') ? 'current' : done.length < total ? 'failed' : 'done'
    const passed = done.filter((post: DiscussionPost) => post.verdict === 'pass').length
    const verdict = at.stage === 'review' && state === 'done' ? (passed === done.length ? 'pass' : 'change') : null
    return { stage: at.stage, version: at.version, state: state, done: passed, total: total, verdict: verdict }
  })
  const finals = posts.filter((post: DiscussionPost) => post.stage === 'final')
  if (finals.length > 0) {
    const final = finals[finals.length - 1]
    return steps.concat([{ stage: 'final', version: final.version ?? 1, state: 'done', done: 0, total: 0, verdict: final.verdict }])
  }
  return discussion.state === 'done' ? steps : steps.concat([{ stage: 'final', version: 0, state: 'todo', done: 0, total: 0, verdict: null }])
}
