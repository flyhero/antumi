import { forChannels, type AgentProfile } from '@antumi/protocol'

// Saved agents to offer beside the bare agents on the new-conversation page, newest first.
export function draftAgentProfiles(profiles: Readonly<Record<string, AgentProfile>>): AgentProfile[] {
  return Object.values(profiles)
    .filter((profile) => profile.showInNewConversation === true && profile.archivedAt === null && !forChannels(profile))
    .sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}
