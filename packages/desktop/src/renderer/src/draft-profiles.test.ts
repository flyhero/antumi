import { describe, expect, it } from 'vitest'
import { AgentProfile } from '@antumi/protocol'
import { draftAgentProfiles } from './draft-profiles'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
const profile = (n: number, extra: Partial<AgentProfile> = {}) => AgentProfile.parse({
  id: id(n), name: `Agent ${n}`, agent: 'claude', archivedAt: null, createdAt: n, updatedAt: n, ...extra
})

describe('draftAgentProfiles', () => {
  it('keeps only visible, usable saved agents, newest first', () => {
    const profiles = {
      [id(1)]: profile(1, { name: 'Older', showInNewConversation: true, createdAt: 10 }),
      [id(2)]: profile(2, { name: 'Newer', showInNewConversation: true, createdAt: 30 }),
      [id(3)]: profile(3, { name: 'Tie Bravo', showInNewConversation: true, createdAt: 20 }),
      [id(4)]: profile(4, { name: 'Tie Alpha', showInNewConversation: true, createdAt: 20 }),
      [id(5)]: profile(5, { name: 'Hidden', showInNewConversation: false }),
      [id(6)]: profile(6, { name: 'Unset' }),
      [id(7)]: profile(7, { name: 'Archived', showInNewConversation: true, archivedAt: 25 }),
      [id(8)]: profile(8, { name: 'Channels only', showInNewConversation: true, audience: 'channels' }),
      [id(9)]: profile(9, { name: 'Both', showInNewConversation: true, audience: 'both', agent: 'codex', createdAt: 25 })
    }
    expect(draftAgentProfiles(profiles).map((each) => each.name)).toEqual(['Newer', 'Both', 'Tie Alpha', 'Tie Bravo', 'Older'])
  })

  it('does not treat an omitted setting as visible and keeps archived or chat-platform-only agents out', () => {
    expect(draftAgentProfiles({ [id(1)]: profile(1) })).toEqual([])
    expect(draftAgentProfiles({ [id(1)]: profile(1, { showInNewConversation: true, archivedAt: 1 }) })).toEqual([])
    expect(draftAgentProfiles({ [id(1)]: profile(1, { showInNewConversation: true, audience: 'channels' }) })).toEqual([])
    expect(draftAgentProfiles({ [id(1)]: profile(1, { showInNewConversation: true, capability: 'readOnly' }) }).map((each) => each.id)).toEqual([id(1)])
  })
})
