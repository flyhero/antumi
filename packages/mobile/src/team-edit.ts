import {
  agentSupportsReadOnly,
  forChannels,
  takesWork,
  type AgentKind,
  type AgentProfile,
  type SquadMember
} from '@antumi/protocol'

export type TeamMemberLabels = {
  leader: string
  leaderRole: string
  developer: string
  developerRole: string
  reviewer: string
  reviewerRole: string
}

export type MemberRuntime = {
  model: string | null
  effort: string | null
  modelProvider: string | null
}

// The lead and reviewer read; the first installed agent develops. The lead and reviewer fall back
// to each other, and to the first ready agent where the computer has no read-only agent ready; the
// core can hold any ready agent to reading by its instructions.
export function defaultSquadMembers(
  installed: readonly AgentKind[],
  labels: TeamMemberLabels,
  createId: () => string,
  providerFor: (agent: AgentKind) => string | null = () => null
): SquadMember[] {
  const readers = installed.filter(agentSupportsReadOnly)
  const [leader = installed[0] ?? 'claude', reviewer = leader] = readers
  const developer = installed[0] ?? 'claude'
  return [
    { id: createId(), name: labels.leader, agent: leader, modelProvider: providerFor(leader), model: null, effort: null, role: labels.leaderRole, capability: 'readOnly' },
    { id: createId(), name: labels.developer, agent: developer, modelProvider: providerFor(developer), model: null, effort: null, role: labels.developerRole, capability: 'develop' },
    { id: createId(), name: labels.reviewer, agent: reviewer, modelProvider: providerFor(reviewer), model: null, effort: null, role: labels.reviewerRole, capability: 'readOnly' }
  ]
}

export function defaultAddedMember(
  installed: readonly AgentKind[],
  name: string,
  createId: () => string,
  providerFor: (agent: AgentKind) => string | null = () => null
): SquadMember {
  const reader = installed.find(agentSupportsReadOnly)
  const agent = reader ?? installed[0] ?? 'claude'
  return { id: createId(), name, agent, modelProvider: providerFor(agent), model: null, effort: null, role: '', capability: reader ? 'readOnly' : 'develop' }
}

// A saved agent supplies its runtime fields; the seat keeps its own name, role and capability,
// as the desktop editor does. A lead always reads.
export function memberWithProfile(member: SquadMember, profile: AgentProfile, leader: boolean): SquadMember {
  return {
    ...member,
    profileId: profile.id,
    name: profile.name,
    agent: profile.agent,
    modelProvider: profile.modelProvider ?? null,
    model: profile.model ?? null,
    effort: profile.effort ?? null,
    capability: leader ? 'readOnly' : profile.capability
  }
}

export function memberWithoutProfile(member: SquadMember, resolved: SquadMember): SquadMember {
  return {
    ...member,
    profileId: null,
    agent: resolved.agent,
    modelProvider: resolved.modelProvider ?? null,
    model: resolved.model ?? null,
    effort: resolved.effort ?? null
  }
}

// What the member runs on when its saved agent changes on the computer: the agent's current
// engine, model and provider, with the seat's own name, role and capability.
export function resolvedMember(member: SquadMember, profiles: Readonly<Record<string, AgentProfile>>): SquadMember {
  const profile = member.profileId ? profiles[member.profileId] : undefined
  if (!profile) return member
  return {
    ...member,
    agent: profile.agent,
    modelProvider: profile.modelProvider ?? null,
    model: profile.model ?? null,
    effort: profile.effort ?? null
  }
}

// Saved agents a team member may link: the user's own, active, and able to take work. A lead only
// links a read-only agent, so its seat does not become a developer by accident.
export function linkableProfiles(profiles: readonly AgentProfile[], leader: boolean): AgentProfile[] {
  return profiles
    .filter((profile) => profile.archivedAt === null && !forChannels(profile) && takesWork(profile) && (!leader || profile.capability === 'readOnly'))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export type LinkedProfileIssue = 'missing' | 'archived' | 'channels' | 'coordinator' | 'capability'

// Why a member's saved-agent link can no longer be saved: it went away, was archived, only answers
// on chat platforms, only coordinates, or no longer has the development capability its seat needs.
export function linkedProfileIssue(member: SquadMember, profiles: Readonly<Record<string, AgentProfile>>): LinkedProfileIssue | null {
  if (!member.profileId) return null
  const profile = profiles[member.profileId]
  if (!profile) return 'missing'
  if (profile.archivedAt !== null) return 'archived'
  if (forChannels(profile)) return 'channels'
  if (!takesWork(profile)) return 'coordinator'
  if (member.capability === 'develop' && profile.capability !== 'develop') return 'capability'
  return null
}

// A member becoming the lead reads, and cannot keep a developer's permission mode.
export function leadMember(member: SquadMember): SquadMember {
  return { ...member, capability: 'readOnly', permissionMode: null }
}

export function membersWithLeader(members: readonly SquadMember[], leader: SquadMember): SquadMember[] {
  return members.map((member) => member.id === leader.id ? leadMember(leader) : member)
}

// The fields a team save sends: a linked profile is resolved by core, so the seat's stored copy
// is not sent back as if it were the agent's current runtime.
export function squadMemberFields(member: SquadMember): SquadMember {
  const { profile: _profile, ...fields } = member
  return fields
}

// What a member saves: the catalog's settled runtime for a custom member, the linked agent's own
// fields for a linked one, and no developer mode on a lead or read-only seat.
export function teamMemberForSave(member: SquadMember, runtime: MemberRuntime | null): SquadMember {
  const { profile: _profile, ...fields } = member
  return {
    ...fields,
    ...(member.profileId || !runtime ? {} : runtime),
    permissionMode: member.capability === 'develop' ? member.permissionMode ?? null : null
  }
}
