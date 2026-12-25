import { describe, expect, it } from 'vitest'
import { agentDescriptor } from './agents'
import { Squad, SquadFields, agentSupportsSquadPlanning, agentSupportsReadOnly, checkSquadStart, squadMemberMode, squadMemberOwnMode, squadModes, squadReadOnlyIssues, squadTakesMode, squadTeamMode, squadTeamModes } from './squad'
import { AGENT_KINDS, type AgentKind } from './agent'
import { AgentProfile } from './agent-profile'
import type { ChatPermissionMode } from './chat'
import { startModes } from './unattended-permission'
import { Task } from './task'
import { checkScheduleTask } from './schedule'
import { rpcSchemas } from './rpc'
import { MOBILE_METHODS } from './mobile-access'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
const fields = () => ({ name: 'Delivery', leaderId: id(1), members: [
  { id: id(1), name: 'Lead', agent: 'claude' as const, capability: 'readOnly' as const },
  { id: id(2), name: 'Build', agent: 'codex' as const, capability: 'develop' as const },
  { id: id(3), name: 'Review', agent: 'cursor' as const, capability: 'readOnly' as const }
] })
describe('squad contracts', () => {
  it('changes only a run member’s model and effort, with an explicit reset to defaults', () => {
    const params = rpcSchemas['squads.setMemberModel'].params
    const pick = { id: id(4), memberId: id(1), model: 'flash', effort: null }
    expect(params.parse({ ...pick, model: ' flash ', agent: 'codex', permissionMode: 'bypass', modelProvider: id(5) })).toEqual(pick)
    expect(params.parse({ ...pick, model: null })).toEqual({ ...pick, model: null })
    expect(params.safeParse({ ...pick, model: ' ' }).success).toBe(false)
    expect(params.safeParse({ ...pick, effort: undefined }).success).toBe(false)
  })

  it('hands a member’s work to another agent with an optional route, kept off phones', () => {
    const params = rpcSchemas['squads.handoffMember'].params
    expect(params.parse({ id: id(4), agent: 'cursor' })).toEqual({ id: id(4), agent: 'cursor' })
    const route = { id: id(4), agent: 'codex', note: '额度用完了', model: 'gpt', effort: null, permissionMode: 'acceptEdits', modelProvider: null }
    expect(params.parse(route)).toEqual(route)
    expect(params.safeParse({ id: id(4), agent: 'nobody' }).success).toBe(false)
    expect(params.safeParse({ id: id(4) }).success).toBe(false)
    expect(Object.keys(MOBILE_METHODS)).not.toContain('squads.handoffMember')
  })

  it('holds any number of members from two, the lead included', () => {
    const roster = (count: number) => [
      { id: id(1), name: 'Lead', agent: 'claude' as const, capability: 'readOnly' as const },
      ...Array.from({ length: count - 1 }, (_, index) => ({ id: id(index + 2), name: `Dev ${index + 1}`, agent: 'codex' as const, capability: 'develop' as const }))
    ]
    expect(SquadFields.safeParse({ ...fields(), members: roster(2) }).success).toBe(true)
    expect(SquadFields.safeParse({ ...fields(), members: roster(30) }).success).toBe(true)
    expect(SquadFields.safeParse({ ...fields(), members: roster(1) }).success).toBe(false)
  })
  it('supports repeated agent kinds with distinct roles and rejects invalid rosters', () => {
    const squad = fields()
    expect(SquadFields.parse(squad).members[0]?.role).toBe('')
    expect(SquadFields.safeParse({ ...squad, leaderId: id(9) }).success).toBe(false)
    expect(SquadFields.safeParse({ ...squad, members: [squad.members[0], squad.members[0], squad.members[1]] }).success).toBe(false)
    expect(SquadFields.safeParse({ ...squad, members: [squad.members[0], { ...squad.members[1], name: 'lead' }] }).success).toBe(false)
  })
  it('lets the user decide whether the leader edits and whether anyone develops', () => {
    const squad = fields()
    expect(SquadFields.safeParse({ ...squad, leaderId: id(2) }).success).toBe(true)
    expect(SquadFields.safeParse({ ...squad, members: squad.members.map((member) => ({ ...member, capability: 'readOnly' })) }).success).toBe(true)
  })
  it.each(['gemini', 'codebuddy', 'kimi'] as const)('requires %s to work as a developer', (agent) => {
    expect(agentSupportsReadOnly(agent)).toBe(false)
    const squad = SquadFields.parse(fields())
    expect(squadReadOnlyIssues({ ...squad, members: squad.members.map((member) =>
      member.capability === 'develop' ? { ...member, agent } : member) })).toEqual([])
  })

  it.each(['claude', 'codex', 'cursor', 'opencode', 'pi', 'dsh', 'zcode', 'codearts', 'antigravity', 'kiro'] as const)('%s supports read-only work', (agent) => {
    expect(agentSupportsReadOnly(agent)).toBe(true)
  })

  it('keeps Antigravity plan mode available without offering squad planning', () => {
    expect(agentDescriptor('antigravity').backendModes?.['agy-cli']).toContain('plan')
    expect(agentSupportsSquadPlanning('antigravity', 'agy-cli')).toBe(false)
    expect(agentSupportsSquadPlanning('antigravity', 'managed-acp')).toBe(false)
    expect(agentSupportsSquadPlanning('antigravity', null)).toBe(false)
    expect(agentSupportsSquadPlanning('claude', null)).toBe(true)
  })

  it('loads legacy squads and reports read-only members without read-only support, never the lead', () => {
    const squad = Squad.parse({ ...fields(), id: id(4), archivedAt: null, createdAt: 0, updatedAt: 0, members: [
      { id: id(3), name: 'Review', agent: 'kimi', capability: 'readOnly' },
      { id: id(2), name: 'Build', agent: 'antigravity', capability: 'develop' },
      { id: id(1), name: 'Lead', agent: 'gemini', capability: 'readOnly' }
    ] })
    expect(squadReadOnlyIssues(squad)).toEqual([{ memberId: id(3), memberName: 'Review', agent: 'kimi' }])
  })

  it('offers the intersection of development modes without promoting permissions', () => {
    const squad = SquadFields.parse(fields())
    expect(squadModes(squad)).toEqual(['ask', 'acceptEdits'])
    expect(squadModes(squad, true)).toContain('bypass')
    const mixed = { ...squad, members: [...squad.members, { ...squad.members[1]!, id: id(4), agent: 'cursor' as const }] }
    expect(squadModes(mixed, true)).toEqual(['ask', 'bypass'])
    expect(squadModes(mixed)).toEqual(['ask'])
  })
  it('blocks unfinished dependencies, running reassignment and scheduled squad execution', () => {
    const task = Task.parse({ id: 't', title: 'Task', details: '', status: 'pending', repos: [{ path: '/p', branch: null, worktreePath: null }], dependsOn: [], agent: 'claude', squadId: id(5), createdAt: 0, updatedAt: 0 })
    expect(checkSquadStart(task, [{ status: 'review' }])).toBe('dependencies-unfinished')
    expect(checkSquadStart({ ...task, status: 'running' }, [])).toBe('not-pending')
    expect(checkSquadStart({ ...task, status: 'running' }, [], true)).toBeNull()
    expect(checkScheduleTask(task, [])).toBe('squad-schedule-unsupported')
    // None named lets each developer go by its own mode (squad-member-modes).
    expect(rpcSchemas['squads.start'].params.parse({ id: 't', squadId: id(5) }).permissionMode).toBeUndefined()
  })

  it('settles each developer\'s mode on its own, never the team\'s intersection', () => {
    const member = (agent: AgentKind, permissionMode?: ChatPermissionMode | null) => ({ agent, permissionMode })
    // Nothing picked (a team saved before): bypass, else the careful unattended mode, else asking.
    expect(squadMemberMode(member('claude'), startModes('claude', undefined))).toBe('bypass')
    expect(squadMemberMode(member('kiro'), startModes('kiro', undefined))).toBe('acceptEdits')
    expect(squadMemberMode(member('cursor'), startModes('cursor', undefined))).toBe('bypass')
    expect(squadMemberMode(member('cursor'), startModes('cursor', undefined).filter((mode) => mode !== 'bypass'))).toBe('ask')
    expect(squadMemberMode(member('claude'), startModes('claude', undefined).filter((mode) => mode !== 'bypass'))).toBe('acceptEdits')
    // Its own pick, and the team's from an older client for one without, as far as its agent goes.
    expect(squadMemberMode(member('claude', 'ask'), startModes('claude', undefined), 'bypass')).toBe('ask')
    expect(squadMemberMode(member('claude'), startModes('claude', undefined), 'ask')).toBe('ask')
    expect(squadMemberMode(member('cursor'), startModes('cursor', undefined).filter((mode) => mode !== 'bypass'), 'bypass')).toBe('auto')
    expect(squadMemberMode(member('claude', 'bypass'), ['ask', 'acceptEdits', 'plan'])).toBe('acceptEdits')
    // The saved agent's mode is the user's word, over the pick in the team.
    const profile = AgentProfile.parse({ id: id(9), name: 'Careful', agent: 'claude', capability: 'develop', permissions: { mode: 'ask' }, createdAt: 0, updatedAt: 0, archivedAt: null })
    expect(squadMemberOwnMode({ ...member('claude', 'bypass'), profile })).toBe('ask')
    expect(squadMemberMode({ ...member('claude', 'bypass'), profile }, startModes('claude', undefined))).toBe('ask')
    const unset = AgentProfile.parse({ ...profile, permissions: null })
    expect(squadMemberMode({ ...member('claude', 'acceptEdits'), profile: unset }, startModes('claude', undefined))).toBe('acceptEdits')
  })

  it('settles a DeepSeek Harness developer in its own modes, never wider than the one named', () => {
    const dsh = (permissionMode?: ChatPermissionMode | null) => ({ agent: 'dsh' as const, permissionMode })
    const offered = startModes('dsh', undefined)
    const careful = offered.filter((mode) => mode !== 'danger-full-access')
    expect(squadMemberMode(dsh(), offered)).toBe('danger-full-access')
    expect(squadMemberMode(dsh('workspace-write'), offered, 'bypass')).toBe('workspace-write')
    expect(squadMemberMode(dsh('danger-full-access'), offered)).toBe('danger-full-access')
    // Without leave to it, and as a team saved before named them.
    expect(squadMemberMode(dsh('danger-full-access'), careful)).toBe('workspace-write')
    expect(squadMemberMode(dsh('bypass'), offered)).toBe('danger-full-access')
    expect(squadMemberMode(dsh('ask'), offered)).toBe('workspace-write')
    // It starts in no auto of its own: the next one down, whoever named it.
    const profile = AgentProfile.parse({ id: id(9), name: 'Auto', agent: 'dsh', capability: 'develop', permissions: { mode: 'auto' }, createdAt: 0, updatedAt: 0, archivedAt: null })
    expect(squadMemberMode({ ...dsh('bypass'), profile }, offered)).toBe('workspace-write')
    expect(squadMemberMode(dsh(), offered, 'auto')).toBe('workspace-write')
    // Another agent takes it by what it stands for, as after a handoff.
    expect(squadMemberMode({ agent: 'codex', permissionMode: 'workspace-write' }, startModes('codex', undefined))).toBe('ask')
  })

  it('gives an agent with nothing as narrow as the mode named the narrowest it has', () => {
    expect(squadMemberMode({ agent: 'trae', permissionMode: 'ask' }, startModes('trae', undefined), 'bypass')).toBe('acceptEdits')
  })

  it('has every agent start a developer in a mode a team takes', () => {
    for (const agent of AGENT_KINDS) {
      const offered = startModes(agent, undefined).filter((mode) => squadTakesMode(mode, true))
      expect(offered, agent).toContain(squadMemberMode({ agent }, offered))
    }
    expect(['workspace-write', 'danger-full-access', 'read-only', 'plan', 'dontAsk'].filter((mode) => squadTakesMode(mode))).toEqual(['workspace-write'])
    expect(squadTakesMode('danger-full-access', true)).toBe(true)
  })

  it('starts or switches a team to any working mode, and names its widest developer\'s where none is', () => {
    expect(squadTeamModes()).toEqual(['ask', 'acceptEdits', 'auto'])
    expect(squadTeamModes(true)).toContain('bypass')
    expect(squadTeamMode(['ask', 'bypass', 'acceptEdits'])).toBe('bypass')
    expect(squadTeamMode([])).toBe('ask')
    expect(squadTeamMode(['workspace-write', 'danger-full-access'])).toBe('bypass')
    expect(squadTeamMode(['workspace-write'])).toBe('ask')
  })

  it('reads a member\'s mode tolerantly', () => {
    const squad = Squad.parse({ ...fields(), id: id(4), archivedAt: null, createdAt: 0, updatedAt: 0, members: fields().members.map((member) => member.capability === 'develop' ? { ...member, permissionMode: 'someday' } : member) })
    expect(squad.members[1]?.permissionMode).toBeNull()
    expect(SquadFields.parse(fields()).members[1]?.permissionMode).toBeUndefined()
  })

  it('takes a member\'s node binding, and reads one saved before it (federated-squads)', () => {
    const remote = Squad.parse({ ...fields(), id: id(4), archivedAt: null, createdAt: 0, updatedAt: 0, members: [
      { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly' },
      { id: id(2), name: 'Build', agent: 'codex', capability: 'develop', nodeId: '00000000-0000-4000-8000-000000000009' }
    ] })
    expect(remote.members[1]?.nodeId).toBe('00000000-0000-4000-8000-000000000009')
    // A member from before the field reads as local, and a malformed one falls back to local.
    expect(Squad.parse({ ...fields(), id: id(4), archivedAt: null, createdAt: 0, updatedAt: 0 }).members[0]?.nodeId).toBeUndefined()
    expect(Squad.parse({ ...fields(), id: id(4), archivedAt: null, createdAt: 0, updatedAt: 0, members: [
      { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly' },
      { id: id(2), name: 'Build', agent: 'codex', capability: 'develop', nodeId: 'not-a-uuid' }
    ] }).members[1]?.nodeId).toBeNull()
  })

  it('keeps the leader on this node while any member runs on another (FR-02, D8④)', () => {
    // A remote member is fine while the lead stays local.
    expect(SquadFields.safeParse({ ...fields(), members: [
      { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly' },
      { id: id(2), name: 'Build', agent: 'codex', capability: 'develop', nodeId: '00000000-0000-4000-8000-000000000009' }
    ] }).success).toBe(true)
    // A remote leader is refused, with the reason the channel guard already uses.
    const parsed = SquadFields.safeParse({ ...fields(), members: [
      { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly', nodeId: '00000000-0000-4000-8000-000000000009' },
      { id: id(2), name: 'Build', agent: 'codex', capability: 'develop' }
    ] })
    expect(parsed.success).toBe(false)
    const issue = parsed.error?.issues[0]
    expect(issue && 'params' in issue ? issue.params : undefined).toMatchObject({ reason: 'squad-leader-remote' })
    // Every member remote with the lead among them is refused too.
    expect(SquadFields.safeParse({ ...fields(), members: [
      { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly', nodeId: '00000000-0000-4000-8000-000000000009' },
      { id: id(2), name: 'Build', agent: 'codex', capability: 'develop', nodeId: '00000000-0000-4000-8000-000000000009' }
    ] }).success).toBe(false)
  })
})
