import {
  DELEGATION_MODES,
  agentDescriptor,
  type AgentKind,
  type AgentProfile,
  type AgentProfileFields,
  type DelegationMode
} from '@antumi/protocol'

// What a phone edits of a saved agent. The rest of its configuration (skills, MCP servers, the
// agents and teams it may call, its projects and avatar) is kept as it is on the computer.
export type AgentProfileEdit = {
  name: string
  description: string
  instructions: string
  agent: AgentKind
  capability: 'readOnly' | 'develop'
  mode: DelegationMode | null
  model: string | null
  effort: string | null
  modelProvider: string | null
}

// The modes its agent can be held to when called, least to most left to it.
export function agentProfileModes(agent: AgentKind): DelegationMode[] {
  return DELEGATION_MODES.filter((mode) => mode in agentDescriptor(agent).modes)
}

export function agentProfileEditOf(profile: AgentProfile | null): AgentProfileEdit {
  return {
    name: profile?.name ?? '',
    description: profile?.description ?? '',
    instructions: profile?.instructions ?? '',
    agent: profile?.agent ?? 'claude',
    capability: profile?.capability ?? 'readOnly',
    mode: profile ? profile.permissions?.mode ?? profile.delegationMode ?? null : null,
    model: profile?.model ?? null,
    effort: profile?.effort ?? null,
    modelProvider: profile?.modelProvider ?? null
  }
}

// A whole save, as agentProfiles.save replaces the fields it is given: what the phone does not
// edit comes back from the profile unchanged. The chosen mode goes in both permissions and
// delegationMode, which core keeps in step (savedPermissions); the permissions the phone does not
// show (unattended delegation, memory) stay as set.
export function agentProfileFields(profile: AgentProfile | null, edit: AgentProfileEdit): AgentProfileFields {
  const permissions = profile?.permissions ? { ...profile.permissions } : undefined
  if (permissions) {
    if (edit.capability === 'develop' && edit.mode) permissions.mode = edit.mode
    else delete permissions.mode
  }
  return {
    name: edit.name.trim(),
    description: edit.description.trim(),
    instructions: edit.instructions.trim(),
    agent: edit.agent,
    model: edit.model,
    effort: edit.effort,
    modelProvider: edit.modelProvider,
    capability: edit.capability,
    delegationMode: edit.capability === 'develop' ? edit.mode : null,
    skills: profile?.skills ?? null,
    mcpServers: profile?.mcpServers ?? null,
    callableProfiles: profile?.callableProfiles ?? [],
    callableSquads: profile?.callableSquads ?? [],
    audience: profile?.audience ?? 'user',
    ...(profile?.projectPaths ? { projectPaths: profile.projectPaths } : {}),
    ...(profile?.coordinator !== undefined ? { coordinator: profile.coordinator } : {}),
    ...(profile?.avatar !== undefined ? { avatar: profile.avatar } : {}),
    ...(profile?.inheritCodingRules !== undefined ? { inheritCodingRules: profile.inheritCodingRules } : {}),
    ...(permissions ? { permissions } : {})
  }
}
