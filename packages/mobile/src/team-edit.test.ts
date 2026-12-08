import { describe, expect, it } from 'vitest'
import { AgentProfile, SquadMember } from '@antumi/protocol'
import {
  defaultAddedMember, defaultSquadMembers, leadMember, linkedProfileIssue, linkableProfiles, membersWithLeader, memberWithProfile,
  memberWithoutProfile, resolvedMember, squadMemberFields, teamMemberForSave
} from './team-edit'

const labels = {
  leader: 'Lead',
  leaderRole: 'Coordinate',
  developer: 'Build',
  developerRole: 'Implement',
  reviewer: 'Review',
  reviewerRole: 'Check'
}

let next = 0
const id = () => `${String(++next).padStart(8, '0')}-0000-4000-8000-000000000000`

const profile = (fields: Record<string, unknown> = {}) => AgentProfile.parse({
  id: id(), name: 'Saved', agent: 'gemini', capability: 'develop', archivedAt: null, createdAt: 1, updatedAt: 1, ...fields
})

describe('team member defaults', () => {
  it('puts read-only engines in the lead and reviewer seats and the first installed agent in development', () => {
    const members = defaultSquadMembers(['gemini', 'codex', 'antigravity'], labels, id)
    expect(members.map(({ agent, capability }) => [agent, capability])).toEqual([
      ['codex', 'readOnly'],
      ['gemini', 'develop'],
      ['antigravity', 'readOnly']
    ])
    expect(members.map((member) => member.name)).toEqual(['Lead', 'Build', 'Review'])
  })

  it('falls back to Claude where no read-only agent is ready', () => {
    expect(defaultSquadMembers([], labels, id).map(({ agent }) => agent)).toEqual(['claude', 'claude', 'claude'])
    expect(defaultSquadMembers(['kimi'], labels, id).map(({ agent }) => agent)).toEqual(['kimi', 'kimi', 'kimi'])
    expect(defaultAddedMember(['kimi'], 'Extra', id)).toMatchObject({ agent: 'kimi', capability: 'develop' })
    expect(defaultAddedMember(['codex'], 'Extra', id)).toMatchObject({ agent: 'codex', capability: 'readOnly' })
  })

  it('gives new seats the computer default provider', () => {
    const members = defaultSquadMembers(['gemini', 'codex'], labels, id, (agent) => agent === 'codex' ? 'gateway' : null)
    expect(members.map(({ agent, modelProvider }) => [agent, modelProvider])).toEqual([['codex', 'gateway'], ['gemini', null], ['codex', 'gateway']])
    expect(defaultAddedMember(['codex'], 'Extra', id, () => 'gateway')).toMatchObject({ modelProvider: 'gateway' })
  })
})

describe('team member links', () => {
  it('takes runtime fields from a linked agent while keeping the seat name, role and lead capability', () => {
    const member = SquadMember.parse({ id: id(), name: 'Seat', agent: 'claude', capability: 'develop', role: 'ship it' })
    const saved = profile({ modelProvider: 'gateway', model: 'flash', effort: 'high' })
    expect(memberWithProfile(member, saved, false)).toMatchObject({
      profileId: saved.id, name: 'Saved', agent: 'gemini', modelProvider: 'gateway', model: 'flash', effort: 'high', capability: 'develop', role: 'ship it'
    })
    expect(memberWithProfile(member, saved, true)).toMatchObject({ name: 'Saved', capability: 'readOnly' })
  })

  it('keeps the current runtime when the link is removed, and follows later changes to the saved agent', () => {
    const member = SquadMember.parse({ id: id(), name: 'Seat', agent: 'claude', capability: 'readOnly' })
    const saved = profile({ model: 'flash' })
    const linked = memberWithProfile(member, saved, false)
    expect(memberWithoutProfile(linked, linked)).toMatchObject({ profileId: null, agent: 'gemini', model: 'flash' })
    const changed = profile({ id: saved.id, agent: 'codex', model: 'gpt', modelProvider: 'gateway' })
    expect(resolvedMember(linked, { [saved.id]: changed })).toMatchObject({ agent: 'codex', model: 'gpt', modelProvider: 'gateway', name: 'Saved' })
    expect(squadMemberFields(linked)).not.toHaveProperty('profile')
  })

  it('offers active agents that take work, and only read-only ones for a lead', () => {
    const active = profile({ name: 'Active' })
    const archived = profile({ name: 'Archived', archivedAt: 2 })
    const channels = profile({ name: 'Channels', audience: 'channels' })
    const coordinator = profile({ name: 'Coordinator', coordinator: true })
    const reader = profile({ name: 'Reader', capability: 'readOnly' })
    expect(linkableProfiles([active, archived, channels, coordinator, reader], false).map((each) => each.name)).toEqual(['Active', 'Reader'])
    expect(linkableProfiles([active, reader], true).map((each) => each.name)).toEqual(['Reader'])
  })

  it('reports why a linked agent can no longer fill its seat', () => {
    const member = SquadMember.parse({ id: id(), name: 'Seat', agent: 'gemini', capability: 'develop' })
    const missing = { ...member, profileId: '99999999-9999-4999-8999-999999999999' }
    expect(linkedProfileIssue(missing, {})).toBe('missing')
    const archived = profile({ archivedAt: 2 })
    expect(linkedProfileIssue({ ...member, profileId: archived.id }, { [archived.id]: archived })).toBe('archived')
    const active = profile({})
    expect(linkedProfileIssue({ ...member, profileId: active.id }, { [active.id]: active })).toBeNull()
    const reader = profile({ capability: 'readOnly' })
    expect(linkedProfileIssue({ ...member, profileId: reader.id }, { [reader.id]: reader })).toBe('capability')
    const channels = profile({ audience: 'channels' })
    expect(linkedProfileIssue({ ...member, profileId: channels.id }, { [channels.id]: channels })).toBe('channels')
    const coordinator = profile({ coordinator: true })
    expect(linkedProfileIssue({ ...member, profileId: coordinator.id }, { [coordinator.id]: coordinator })).toBe('coordinator')
  })
})

describe('team member saves', () => {
  it('keeps the catalog runtime for a custom member and drops a developer mode from a read-only seat', () => {
    const member = SquadMember.parse({ id: id(), name: 'Build', agent: 'claude', capability: 'develop', permissionMode: 'bypass' })
    expect(teamMemberForSave(member, { model: 'sonnet', effort: 'high', modelProvider: 'gateway' })).toMatchObject({
      model: 'sonnet', effort: 'high', modelProvider: 'gateway', permissionMode: 'bypass'
    })
    expect(teamMemberForSave({ ...member, capability: 'readOnly' }, null)).toMatchObject({ permissionMode: null })
  })

  it('carries the unsaved fields when a member becomes the lead', () => {
    const member = SquadMember.parse({ id: id(), name: 'Build', agent: 'claude', capability: 'develop', role: 'ship', permissionMode: 'bypass' })
    expect(membersWithLeader([member], { ...member, name: 'Renamed', role: 'lead now' })[0]).toMatchObject({
      name: 'Renamed', role: 'lead now', capability: 'readOnly', permissionMode: null
    })
    expect(leadMember(member)).toMatchObject({ capability: 'readOnly', permissionMode: null })
  })
})
