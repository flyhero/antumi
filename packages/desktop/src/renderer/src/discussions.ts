import { localized, t } from './i18n'
import { useEffect } from 'react'
import { create } from 'zustand'
import { checkDiscussionProfile, MAX_DISCUSSION_MEMBER_NAME, mergePosts, researchRound, reviewRound, type AgentKind, type AgentProfile, type Discussion, type DiscussionAction, type DiscussionAttachmentInput, type DiscussionCreate, type DiscussionFormat, type DiscussionMemberFields, type DiscussionMemberStatus, type DiscussionPost, type DiscussionPreset, type DiscussionPresetFields, type DiscussionState, type RpcConnection } from '@antumi/protocol'
import { perform, useCore } from './core-store'
import { useOutOfReach } from './host-links'
import type { FormatChoice } from './discussion-formats'
import { agentLabel } from './labels'
import { coreOf, hostOf } from './hosts'
import type { HostKey } from '../../shared/backend-location'

// Each open group chat's posts, by discussion id: fetched when its page opens, kept up by
// discussions.posts after. A discussion not fetched yet has no entry, so a post or two arriving
// for it is not mistaken for all of them.
export const useDiscussionPosts = create<Record<string, DiscussionPost[]>>()(() => ({}))

export function receiveDiscussionPosts(discussionId: string, posts: readonly DiscussionPost[]): void {
  useDiscussionPosts.setState((all) => {
    const known = all[discussionId]
    if (!known) return all
    return { ...all, [discussionId]: mergePosts(known, posts) }
  })
}

export function forgetDiscussionPosts(discussionId: string): void {
  readOver.delete(discussionId)
  useDiscussionPosts.setState((all) => {
    const { [discussionId]: _gone, ...rest } = all
    return rest
  }, true)
}

// The connection each one's posts were read over. What was posted while there was none is only in what
// the next one answers.
const readOver = new Map<string, RpcConnection>()

export async function loadDiscussionPosts(discussionId: string): Promise<void> {
  const host = hostOf(discussionId)
  const posts = await perform(host, async (rpc) => {
    const read = await rpc.call('discussions.posts', { id: discussionId })
    readOver.set(discussionId, rpc)
    return read
  })
  // What arrived while asking is newer than the answer, or the same.
  if (posts) useDiscussionPosts.setState((all) => ({ ...all, [discussionId]: mergePosts(posts, all[discussionId] ?? []) }))
}

// An open group chat's posts, read anew on each connection; out of reach there is nothing to ask.
export function useOpenDiscussionPosts(discussionId: string): DiscussionPost[] | undefined {
  const posts = useDiscussionPosts((all) => all[discussionId])
  const rpc = useCore((s) => s.rpc)
  const outOfReach = useOutOfReach() !== null
  useEffect(() => {
    if (rpc ? !posts || readOver.get(discussionId) !== rpc : !posts && !outOfReach) void loadDiscussionPosts(discussionId)
  }, [discussionId, posts, rpc, outOfReach])
  return posts
}

export function createDiscussion(host: HostKey, fields: DiscussionCreate): Promise<Discussion | null> {
  return perform(host, (rpc) => rpc.call('discussions.create', fields))
}

export async function saveDiscussionPreset(host: HostKey, fields: DiscussionPresetFields, id?: string): Promise<DiscussionPreset | null> {
  const preset = await perform(host, (rpc) => rpc.call('discussionPresets.save', { ...fields, ...(id ? { id } : {}) }))
  if (preset) {
    coreOf(host).setState((state) => ({
      discussionPresets: [preset, ...state.discussionPresets.filter((item) => item.id !== preset.id)]
    }))
  }
  return preset
}

export async function saveDiscussionPresetFromDiscussion(discussionId: string, name: string, description = ''): Promise<DiscussionPreset | null> {
  const host = hostOf(discussionId)
  const preset = await perform(host, (rpc) => rpc.call('discussionPresets.saveFromDiscussion', { discussionId, name, description }))
  if (preset) {
    coreOf(host).setState((state) => ({
      discussionPresets: [preset, ...state.discussionPresets.filter((item) => item.id !== preset.id)]
    }))
  }
  return preset
}

export async function deleteDiscussionPreset(host: HostKey, id: string): Promise<{ ok: true } | null> {
  const result = await perform(host, (rpc) => rpc.call('discussionPresets.delete', { id }))
  if (result) {
    coreOf(host).setState((state) => ({
      discussionPresets: state.discussionPresets.filter((item) => item.id !== id)
    }))
  }
  return result
}

// A member as picked: name is null while it follows the agent and model; permissionMode is unset
// until its picker settles on the agent's initial mode. profileId: the saved agent it is, whose name
// and agent, model and provider it goes with whatever the rest says (memberAsJoining).
export type DiscussionMemberDraft = {
  key: string
  profileId?: string
  agent: AgentKind
  modelProvider?: string
  model?: string
  effort?: string
  permissionMode?: DiscussionMemberFields['permissionMode']
  name: string | null
  role: string
}

// rounds: null while the format's own default applies.
export type DiscussionDraftSettings = {
  choice: FormatChoice
  members: DiscussionMemberDraft[]
  chair: number
  rounds: number | null
  anonymous: boolean
  requirements: string
}

// Copies a saved group chat config into independent draft settings so temporary edits never mutate
// or overwrite the saved preset.
export function discussionPresetDraftSettings(
  preset: Pick<DiscussionPreset, 'members' | 'chair' | 'format' | 'maxRounds' | 'anonymous' | 'requirements'>,
  createKey: () => string = () => crypto.randomUUID()
): DiscussionDraftSettings {
  return {
    choice: preset.format,
    members: preset.members.map((member) => ({
      key: createKey(),
      ...(member.profileId ? { profileId: member.profileId } : {}),
      agent: member.agent,
      ...(member.modelProvider ? { modelProvider: member.modelProvider } : {}),
      ...(member.model ? { model: member.model } : {}),
      ...(member.effort ? { effort: member.effort } : {}),
      ...(member.permissionMode ? { permissionMode: member.permissionMode } : {}),
      name: member.name,
      role: member.role
    })),
    chair: Math.min(Math.max(0, preset.chair), Math.max(0, preset.members.length - 1)),
    rounds: preset.maxRounds,
    anonymous: preset.anonymous,
    requirements: preset.requirements
  }
}

// A member as it will join: one that is a saved agent goes by the agent as it is now, as core will
// have it; one whose agent is gone shows as it was picked.
export function memberAsJoining(member: DiscussionMemberDraft, profiles: Readonly<Record<string, AgentProfile>>): DiscussionMemberDraft {
  const profile = member.profileId ? profiles[member.profileId] : undefined
  if (!profile) return member
  const { modelProvider: _provider, model: _model, effort: _effort, ...rest } = member
  return {
    ...rest, agent: profile.agent, name: profile.name,
    ...(profile.modelProvider ? { modelProvider: profile.modelProvider } : {}),
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.effort ? { effort: profile.effort } : {})
  }
}

// Whether a member is a saved agent that can no longer sit in a group chat: it holds the start back.
export function memberProfileUnavailable(member: DiscussionMemberDraft, profiles: Readonly<Record<string, AgentProfile>>): boolean {
  return Boolean(member.profileId) && checkDiscussionProfile(member.profileId ? profiles[member.profileId] : null) !== null
}

export function addDiscussionMember(id: string, member: DiscussionMemberFields): Promise<Discussion | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.addMember', { id, member }))
}

export function removeDiscussionMember(id: string, memberId: string): Promise<Discussion | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.removeMember', { id, memberId }))
}

export function setDiscussionProjects(id: string, projectPaths: readonly string[]): Promise<Discussion | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.setProjects', { id, projectPaths: [...projectPaths] }))
}

export function postToDiscussion(id: string, text: string, mentions: readonly string[], attachments: DiscussionAttachmentInput = {}): Promise<DiscussionPost | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.post', { id, text, mentions: [...mentions], ...attachments }))
}

export function newDiscussionTopic(id: string, text: string, attachments: DiscussionAttachmentInput = {}): Promise<DiscussionPost | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.newTopic', { id, text, ...attachments }))
}

export function controlDiscussion(id: string, action: DiscussionAction): Promise<Discussion | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.control', { id, action }))
}

export function renameDiscussion(id: string, title: string): Promise<Discussion | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.rename', { id, title }))
}

export function setDiscussionPinned(id: string, pinned: boolean): Promise<Discussion | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.setPinned', { id, pinned }))
}

export function archiveDiscussion(id: string, archived: boolean): Promise<Discussion | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.setArchived', { id, archived }))
}

export function deleteDiscussion(id: string): Promise<{ ok: true } | null> {
  const host = hostOf(id)
  return perform(host, (rpc) => rpc.call('discussions.delete', { id }))
}

export const DISCUSSION_STATE_LABEL: Record<DiscussionState, string> = localized(() => ({
  running: t('discussions.discussing'),
  pausing: t('discussions.pauseAfterThisRound'),
  paused: t('SquadWorkPanel.paused'),
  done: t('discussions.summarized')
}))

export const MEMBER_STATUS_LABEL: Record<DiscussionMemberStatus, string> = localized(() => ({
  idle: t('SquadWorkPanel.idle'),
  working: t('discussions.speaking'),
  awaiting: t('ChatPlan.awaitingYourApproval')
}))

// Where the discussion stands, in a few words for its header and its row.
// Rounds count from the topic now discussed.
export function discussionProgress(discussion: Pick<Discussion, 'state' | 'step' | 'round' | 'lastRound' | 'topicStart'> & { format?: DiscussionFormat }): string {
  if (discussion.format === 'review') return reviewProgress(discussion)
  if (discussion.format === 'research') return researchProgress(discussion)
  if (discussion.format === 'free') return freeProgress(discussion)
  if (discussion.state === 'done') return DISCUSSION_STATE_LABEL.done
  const { round, lastRound, topicStart } = discussion
  const where = discussion.step === 'summary' ? t('DiscussionView.summary') : round > topicStart ? t('discussions.round', { value1: round - topicStart, value2: Math.max(round, lastRound) - topicStart }) : t('SquadWorkPanel.preparing')
  return discussion.state === 'running' ? where : `${where} · ${DISCUSSION_STATE_LABEL[discussion.state]}`
}

// A review by the draft it is on and what is being done with it.
function reviewProgress(discussion: Pick<Discussion, 'state' | 'step' | 'round'>): string {
  if (discussion.state === 'done') return t('discussions.reviewDone')
  const { stage, version } = reviewRound(Math.max(discussion.round, 1))
  const where = discussion.step === 'summary' ? t('discussions.reviewFinishing') : stage === 'review' ? t('discussions.reviewReviewing', { version }) : stage === 'draft' ? t('discussions.reviewDrafting') : t('discussions.reviewRevising', { version })
  return discussion.state === 'running' ? where : `${where} · ${DISCUSSION_STATE_LABEL[discussion.state]}`
}

// A free chat has no rounds and no end: members are answering, the chair is summing up, or it waits.
function freeProgress(discussion: Pick<Discussion, 'state' | 'step'>): string {
  if (discussion.state !== 'running' && discussion.state !== 'pausing') return t('discussions.freeIdle')
  return discussion.step === 'summary' ? t('discussions.freeSumming') : t('discussions.freeAnswering')
}

function researchProgress(discussion: Pick<Discussion, 'state' | 'step' | 'round'>): string {
  if (discussion.state === 'done') return t('discussions.researchDone')
  const stage = researchRound(Math.max(discussion.round, 1))
  const where = stage === 'split' ? t('discussions.researchSplitting') : stage === 'research' ? t('discussions.researchResearching') : t('discussions.researchReporting')
  return discussion.state === 'running' ? where : `${where} · ${DISCUSSION_STATE_LABEL[discussion.state]}`
}

// A member's name until the user gives it one: its agent, and the model where one is picked.
// A model id too long for a name keeps its end, which tells models of one provider apart.
export function defaultMemberName(agent: AgentKind, model: string | null): string {
  if (!model) return agentLabel(agent)
  const lead = `${agentLabel(agent)} · `
  const room = MAX_DISCUSSION_MEMBER_NAME - lead.length
  return `${lead}${model.length > room ? `…${model.slice(1 - room)}` : model}`
}

// The name itself, or numbered where the group already has a member by it.
export function freeMemberName(base: string, taken: readonly string[]): string {
  const used = new Set(taken.map((name) => name.toLowerCase()))
  let name = base
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const number = ` ${n}`
    name = `${base.slice(0, MAX_DISCUSSION_MEMBER_NAME - number.length)}${number}`
  }
  return name
}

export { EVERYONE, mentionChoices, mentionedMembers, mentionQuery, mergePosts } from '@antumi/protocol'
