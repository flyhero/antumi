import { describe, expect, it } from 'vitest'
import { AgentProfile, AgentProfileFields } from '@antumi/protocol'
import { agentProfileEditOf, agentProfileFields, agentProfileModes } from './agent-profile-edit'

const id = '11111111-1111-4111-8111-111111111111'
const profile = AgentProfile.parse({
  id,
  name: '审查员',
  description: '看代码',
  instructions: '只读审查',
  agent: 'codex',
  model: 'gpt-5',
  effort: 'high',
  modelProvider: null,
  capability: 'develop',
  delegationMode: 'auto',
  skills: [{ repo: 'repo', skill: 'review' }],
  mcpServers: ['github'],
  callableProfiles: ['22222222-2222-4222-8222-222222222222'],
  callableSquads: ['33333333-3333-4333-8333-333333333333'],
  audience: 'both',
  permissions: { mode: 'auto', unattendedDelegation: true, memory: 'direct' },
  projectPaths: ['/work/project'],
  avatar: { mascot: 'cat', color: 'clay' },
  inheritCodingRules: false,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 2
})

describe('editing a saved agent on a phone', () => {
  it('starts from what the profile has', () => {
    expect(agentProfileEditOf(profile)).toMatchObject({
      name: '审查员', description: '看代码', instructions: '只读审查', agent: 'codex',
      capability: 'develop', mode: 'auto', model: 'gpt-5', effort: 'high', modelProvider: null
    })
    expect(agentProfileEditOf(null)).toMatchObject({ name: '', capability: 'readOnly', mode: null })
  })

  it('keeps every field the phone does not edit, and points both modes at the one chosen', () => {
    const fields = AgentProfileFields.parse(agentProfileFields(profile, { ...agentProfileEditOf(profile), name: '  新名字  ', mode: 'bypass' }))
    expect(fields.name).toBe('新名字')
    expect(fields).toMatchObject({
      skills: profile.skills, mcpServers: profile.mcpServers, callableProfiles: profile.callableProfiles,
      callableSquads: profile.callableSquads, audience: 'both', projectPaths: profile.projectPaths,
      avatar: profile.avatar, inheritCodingRules: false, delegationMode: 'bypass'
    })
    expect(fields.permissions).toEqual({ mode: 'bypass', unattendedDelegation: true, memory: 'direct' })
  })

  it('clears the mode without losing the other permissions', () => {
    const fields = AgentProfileFields.parse(agentProfileFields(profile, { ...agentProfileEditOf(profile), mode: null }))
    expect(fields.delegationMode).toBeNull()
    expect(fields.permissions).toEqual({ unattendedDelegation: true, memory: 'direct' })
  })

  it('does not keep a hidden mode when the agent becomes read-only', () => {
    const fields = AgentProfileFields.parse(agentProfileFields(profile, { ...agentProfileEditOf(profile), capability: 'readOnly', mode: 'bypass' }))
    expect(fields.capability).toBe('readOnly')
    expect(fields.delegationMode).toBeNull()
    expect(fields.permissions).toEqual({ unattendedDelegation: true, memory: 'direct' })
  })

  it('makes a new agent with the user defaults and no permissions of its own', () => {
    const fields = AgentProfileFields.parse(agentProfileFields(null, {
      name: ' 新智能体 ', description: '', instructions: '', agent: 'claude', capability: 'readOnly',
      mode: null, model: null, effort: null, modelProvider: null
    }))
    expect(fields).toMatchObject({ name: '新智能体', audience: 'user', skills: null, mcpServers: null, callableProfiles: [], callableSquads: [] })
    expect(fields.permissions).toBeUndefined()
  })

  it('offers only the delegation modes the agent has', () => {
    expect(agentProfileModes('claude')).toEqual(expect.arrayContaining(['ask', 'acceptEdits']))
    expect(agentProfileModes('hermes')).toEqual(expect.arrayContaining(['ask', 'acceptEdits', 'auto']))
    expect(agentProfileModes('hermes')).not.toContain('bypass')
  })
})
