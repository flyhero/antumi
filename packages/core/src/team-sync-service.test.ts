import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SyncedTeam, type SyncedTeamCopy } from '@antumi/protocol'
import { TaskStore } from './task-store'
import { SyncedTeamStore } from './synced-team-store'
import { RemoteConfigPermissionStore } from './remote-config-permission-store'
import { PeerAuditStore } from './peer-audit-store'
import { TeamSyncService } from './team-sync-service'
import { Rejection } from './rejection'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('TeamSyncService', () => {
  let dir: string
  let file: string
  let now: number
  let teams: SyncedTeamStore
  let permissions: RemoteConfigPermissionStore
  let audit: PeerAuditStore
  let service: TeamSyncService

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-sync-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    now = 1_000
    teams = new SyncedTeamStore(file, () => now)
    permissions = new RemoteConfigPermissionStore(file, () => now)
    audit = new PeerAuditStore(file, undefined, () => now)
    service = new TeamSyncService(teams, permissions, audit, { now: () => now })
  })
  afterEach(() => {
    teams.close()
    permissions.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const team = (fields: Partial<SyncedTeam> = {}): SyncedTeam => SyncedTeam.parse({
    id: id(1), name: 'Delivery', description: '', instructions: '',
    members: [
      { id: id(2), name: 'Lead', agent: 'claude', model: null, effort: null, capability: 'readOnly', nodeId: null, allowRemoteEdit: true },
      { id: id(3), name: 'Build', agent: 'codex', model: null, effort: null, capability: 'develop', nodeId: id(9), allowRemoteEdit: true }
    ],
    leaderId: id(2), originPeerId: id(4), version: 1, syncedAt: 0, ...fields
  })

  it('keeps the copy it accepted and reads it back', () => {
    const copy = service.push(team())
    expect(copy.acceptedVersion).toBe(1)
    expect(copy.team.id).toBe(id(1))
    expect(service.list()).toHaveLength(1)
    expect(service.get(id(1))?.team.version).toBe(1)
    expect(audit.list({ kind: 'remote_config_synced' })).toHaveLength(1)
  })

  it('keeps the newer version and drops the older (RK-08)', () => {
    service.push(team({ version: 3 }))
    // An older push is dropped, never merged.
    const dropped = service.push(team({ version: 2 }))
    expect(service.get(id(1))?.team.version).toBe(3)
    expect(dropped.acceptedVersion).toBe(3)
  })

  it('drops an older push before touching the local agent config or versions (RK-08/HC-05)', () => {
    const applied: { memberId: string; version: number }[] = []
    const configured = new TeamSyncService(teams, permissions, audit, {
      now: () => now,
      agentConfig: () => ({ externalVersion: 1, offered: ['ask', 'acceptEdits'], ceiling: 'acceptEdits' }),
      applyAgentConfig: (member, version) => applied.push({ memberId: member.id, version })
    })
    const v3 = team({ version: 3 })
    configured.push(v3)
    expect(applied).toHaveLength(1)
    // A late push of an older version carries a different (stale) agent config; it must not be
    // applied to the profile nor advance anything, the newer copy stays.
    const stale = configured.push({
      ...v3, version: 2,
      members: v3.members.map((member) => member.id === id(3) ? { ...member, model: 'gpt-old' } : member)
    })
    expect(stale.acceptedVersion).toBe(3)
    expect(applied).toHaveLength(1)
    expect(configured.get(id(1))?.team.version).toBe(3)
    expect(audit.list({ kind: 'remote_config_synced' })).toHaveLength(1)
  })

  it('carries the coordination mode inside the whitelist (FR-09)', () => {
    const base = team()
    const pushed = service.push({ ...base, members: base.members.map((member, index) => index === 1 ? { ...member, coordinator: true } : member) })
    expect(pushed.team.members[1]?.coordinator).toBe(true)
  })

  it('refuses a push carrying a field outside the whitelist (FR-09/十一)', () => {
    const base = team()
    const smuggled = { ...base, members: [base.members[0], { ...base.members[1], token: 'sk-secret' }] }
    expect(() => service.push(smuggled as SyncedTeam)).toThrow(/field-not-allowed|白名单/)
  })

  it('refuses a push carrying a credential-shaped field on the team itself', () => {
    const smuggled = { ...team(), apiKey: 'sk-secret' }
    expect(() => service.push(smuggled as SyncedTeam)).toThrow(/field-not-allowed|白名单/)
  })

  it('refuses a push whose leader is not a member', () => {
    expect(() => service.push(team({ leaderId: id(7) }))).toThrow(/squad-leader-missing|队长/)
  })

  it('removes a copy', () => {
    service.push(team())
    service.remove(id(1))
    expect(service.list()).toHaveLength(0)
  })

  it('defaults a member to allowing remote edits (D7)', () => {
    expect(service.canEditRemote(id(3))).toBe(true)
  })

  it('records the switch per member, one row each (D7)', () => {
    service.setRemoteEditPermission(id(3), id(4), id(5), false)
    expect(service.canEditRemote(id(3))).toBe(false)
    // Another member's switch is unaffected.
    expect(service.canEditRemote(id(2))).toBe(true)
    expect(audit.list({ kind: 'remote_config_edit' })).toHaveLength(1)
  })

  it('flips a member back to allowed', () => {
    service.setRemoteEditPermission(id(3), id(4), id(5), false)
    service.setRemoteEditPermission(id(3), id(4), id(5), true)
    expect(service.canEditRemote(id(3))).toBe(true)
  })
})

// FR-09/HC-05: the node holding the agent is the authority. Remote edits may not widen its mode,
// and a stale baseVersion is refused as config-conflict rather than field-merged.
describe('TeamSyncService config authority (HC-05)', () => {
  let dir: string
  let file: string
  let teams: SyncedTeamStore
  let permissions: RemoteConfigPermissionStore
  let audit: PeerAuditStore
  let service: TeamSyncService
  let externalVersion: number

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-sync-hc05-'))
    file = path.join(dir, 'antumi.db')
    new TaskStore(file).close()
    teams = new SyncedTeamStore(file)
    permissions = new RemoteConfigPermissionStore(file)
    audit = new PeerAuditStore(file)
    externalVersion = 100
    service = new TeamSyncService(teams, permissions, audit, {
      agentConfig: () => ({ externalVersion, offered: ['ask', 'acceptEdits'], ceiling: 'acceptEdits' })
    })
  })
  afterEach(() => {
    teams.close()
    permissions.close()
    audit.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const team = (fields: Partial<SyncedTeam> = {}, memberFields: Record<string, unknown> = {}): SyncedTeam => SyncedTeam.parse({
    id: id(1), name: 'Delivery', description: '', instructions: '',
    members: [
      { id: id(2), name: 'Lead', agent: 'claude', model: null, effort: null, capability: 'readOnly', nodeId: null, allowRemoteEdit: true },
      { id: id(3), name: 'Build', agent: 'codex', model: null, effort: null, capability: 'develop', nodeId: id(9), allowRemoteEdit: true, ...memberFields }
    ],
    leaderId: id(2), originPeerId: id(4), version: 1, syncedAt: 0, ...fields
  })

  it('narrows a permission mode to what the agent offers and its owner allows', () => {
    const copy = service.push(team({}, { permissionMode: 'bypass', baseVersion: 0 }))
    expect(copy.team.members[1]?.permissionMode).toBe('acceptEdits')
    expect(copy.team.members[1]?.configVersion).toBe(1)
  })

  it('refuses a push that would widen past the owner ceiling (permission-widened)', () => {
    const serviceWithHighCeiling = new TeamSyncService(teams, permissions, audit, {
      agentConfig: () => ({ offered: ['ask', 'bypass'], ceiling: 'ask' })
    })
    expect(() => serviceWithHighCeiling.push(team({}, { permissionMode: 'bypass', baseVersion: 0 }))).toThrow(/permission-widened|权限/)
    expect(audit.list({ kind: 'permission_widened' })).toHaveLength(1)
    expect(service.get(id(1))).toBeNull()
  })

  it('refuses when every offered mode is wider than the requested mode (no reverse widening)', () => {
    const wideOnly = new TeamSyncService(teams, permissions, audit, {
      agentConfig: () => ({ offered: ['ask', 'auto'], ceiling: 'auto' })
    })
    expect(() => wideOnly.push(team({}, { permissionMode: 'read-only', baseVersion: 0 }))).toThrow(/permission-widened|权限/)
    expect(audit.list({ kind: 'permission_widened' })).toHaveLength(1)
    expect(wideOnly.get(id(1))).toBeNull()
  })

  it('refuses a stale baseVersion and carries the new configVersion back (config-conflict)', () => {
    const first = service.push(team({}, { baseVersion: 0 }))
    expect(first.team.members[1]?.configVersion).toBe(1)
    // A second initiator read version 1, but the owner edited the local agent in the meantime.
    externalVersion = 101
    expect(() => service.push(team({ version: 2 }, { baseVersion: 1 }))).toThrow(/config-conflict|刷新/)
    expect(audit.list({ kind: 'config_conflict' })).toHaveLength(1)
    expect(service.get(id(1))?.team.version).toBe(1)
    // A fresh baseVersion builds on the latest version; no field-level merge happens. The owner's
    // external edit already advanced the version to 2, and this push changes no gated field, so
    // the version it carries back stays 2 — a no-change push never climbs it further (HC-05).
    const second = service.push(team({ version: 2 }, { baseVersion: 2 }))
    expect(second.team.members[1]?.configVersion).toBe(2)
  })

  it('refuses an edit without a baseVersion once the member already holds a version (HC-05)', () => {
    service.push(team({}, { baseVersion: 0 }))
    // The first copy may omit the baseline; a later edit of a held member may not — an unknown
    // baseline would silently overwrite what the owner last saved.
    expect(() => service.push(team({ version: 2 }, {}))).toThrow(/config-conflict|基准版本/)
    expect(service.get(id(1))?.team.version).toBe(1)
    // The refusal publishes the current version, so a refreshed push on it succeeds.
    const second = service.push(team({ version: 2 }, { baseVersion: 1 }))
    expect(second.team.members[1]?.configVersion).toBe(1)
  })

  it('does not advance the config version when a push changes no gated field (HC-05)', () => {
    const first = service.push(team({}, { baseVersion: 0 }))
    expect(first.team.members[1]?.configVersion).toBe(1)
    const second = service.push(team({ version: 2 }, { baseVersion: 1 }))
    expect(second.team.members[1]?.configVersion).toBe(1)
    // A real edit advances it exactly once.
    const third = service.push(team({ version: 3 }, { baseVersion: 1, model: 'gpt-5.2' }))
    expect(third.team.members[1]?.configVersion).toBe(2)
  })

  it('accepts an owner-only role change despite a stale baseVersion (FR-09)', () => {
    const first = service.push(team({}, { baseVersion: 0 }))
    expect(first.team.members[1]?.configVersion).toBe(1)
    externalVersion = 101
    // The owner edited the role on their own node; the initiator pushes the new role with the
    // baseVersion it last saw. Owner fields are never refused as a remote config conflict.
    const next = service.push(team({ version: 2 }, { baseVersion: 0, role: '负责构建' }))
    expect(next.team.members[1]?.role).toBe('负责构建')
    expect(audit.list({ kind: 'config_conflict' })).toHaveLength(0)
  })

  it('only checks and applies the member bound to this node in a multi-node team (FR-09)', () => {
    const checked: string[] = []
    const applied: string[] = []
    const multi = new TeamSyncService(teams, permissions, audit, {
      agentConfig: (member) => {
        checked.push(member.id)
        return { externalVersion: 100, offered: ['ask', 'acceptEdits'], ceiling: 'acceptEdits' }
      },
      applyAgentConfig: (member) => applied.push(member.id)
    })
    const base = team()
    const pushed = multi.push({
      ...base,
      members: [
        base.members[0]!,
        base.members[1]!,
        { id: id(5), name: 'Other', agent: 'codex', role: '', model: null, effort: null, capability: 'develop', nodeId: id(10), allowRemoteEdit: true }
      ]
    }, { localPeerId: id(9) })
    expect(pushed.team.members).toHaveLength(3)
    expect([...new Set(checked)]).toEqual([id(3)])
    expect(applied).toEqual([id(3)])
  })

  it('applies whitelisted LLM fields to the owner\'s local config only when allowed (FR-09)', () => {
    const applied: string[] = []
    const local = new TeamSyncService(teams, permissions, audit, {
      now: () => 1_000,
      applyAgentConfig: (member) => applied.push(member.id)
    })
    local.push(team())
    expect(applied).toEqual([id(3)])
    applied.length = 0
    local.push(team({ version: 2 }, { allowRemoteEdit: false }))
    expect(applied).toEqual([])
  })

  it('keeps a locked member\'s config on a push: no field written, no version advanced (FR-09)', () => {
    const applied: string[] = []
    const local = new TeamSyncService(teams, permissions, audit, {
      agentConfig: () => ({ externalVersion, offered: ['ask', 'acceptEdits'], ceiling: 'acceptEdits' }),
      applyAgentConfig: (member) => applied.push(member.id)
    })
    const first = local.push(team({ version: 1 }, { allowRemoteEdit: false, baseVersion: 0 }))
    expect(first.team.members[1]?.allowRemoteEdit).toBe(false)
    expect(first.team.members[1]?.configVersion).toBeUndefined()
    expect(applied).toEqual([])
    // A push that changes a gated field while the switch is off is refused, never written silently.
    expect(() => local.push(team({ version: 2 }, { allowRemoteEdit: false, baseVersion: 1, model: 'other-model' }))).toThrow(/remote-edit-disabled|未允许远程修改/)
    expect(applied).toEqual([])
    expect(local.get(id(1))?.team.version).toBe(1)
    // The same locked config again is accepted and carries the version it held, writing nothing.
    const same = local.push(team({ version: 2 }, { allowRemoteEdit: false, baseVersion: 1 }))
    expect(same.team.members[1]?.configVersion).toBe(first.team.members[1]?.configVersion)
    expect(applied).toEqual([])
  })

  it('drops a copy on cleanup, notifying clients and auditing (MC-04)', () => {
    const removed: string[] = []
    const notified = new TeamSyncService(teams, permissions, audit, { now: () => 1_000, onRemoved: (squadId) => removed.push(squadId) })
    notified.push(team({ version: 2 }))
    notified.remove(id(1), 2, id(9))
    expect(notified.get(id(1))).toBeNull()
    expect(removed).toEqual([id(1)])
    expect(audit.list({ kind: 'synced_team_removed', peerId: id(9) })).toHaveLength(1)
  })

  it('ignores a stale cleanup that predates the accepted copy (MC-04)', () => {
    service.push(team({ version: 4 }))
    service.remove(id(1), 2)
    expect(service.get(id(1))?.team.version).toBe(4)
    expect(audit.list({ kind: 'synced_team_removed' })).toHaveLength(0)
    service.remove(id(1), 4)
    expect(service.get(id(1))).toBeNull()
  })

  it('advance the version when the owner edits the local agent config outside a push', () => {
    let externalVersion = 1
    const configured = new TeamSyncService(teams, permissions, audit, {
      agentConfig: () => ({ externalVersion, offered: ['ask', 'acceptEdits'], ceiling: 'acceptEdits' })
    })
    configured.push(team({}, { baseVersion: 0 }))
    externalVersion = 2
    expect(() => configured.push(team({ version: 2 }, { baseVersion: 1 }))).toThrow(/刷新/)
    try { configured.push(team({ version: 2 }, { baseVersion: 1 })) } catch (error) {
      expect((error as Rejection).payload).toMatchObject({ currentVersion: 2 })
    }
  })

  it('persists config versions across a restart (P1)', () => {
    let externalVersion = 1
    const config = () => ({ externalVersion, offered: ['ask', 'acceptEdits'] as const, ceiling: 'acceptEdits' as const })
    const first = new TeamSyncService(teams, permissions, audit, { agentConfig: config })
    first.push(team({}, { baseVersion: 0 }))
    externalVersion = 2
    const reopened = new TeamSyncService(teams, permissions, audit, { agentConfig: config })
    expect(() => reopened.push(team({ version: 2 }, { baseVersion: 1 }))).toThrow(/刷新/)
  })

  it('refuses a push when the local agent config is ambiguous (P2)', () => {
    const ambiguous = new TeamSyncService(teams, permissions, audit, {
      agentConfig: () => ({ offered: [], ceiling: null, conflict: '本机存在多个同名同引擎智能体配置' })
    })
    expect(() => ambiguous.push(team())).toThrow(/同名同引擎/)
    expect(audit.list({ kind: 'config_conflict' })).toHaveLength(1)
    expect(ambiguous.get(id(1))).toBeNull()
  })
})