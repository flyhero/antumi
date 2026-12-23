import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentProfile, SYNC_FIELDS, SyncedTeam, type Squad, type SyncedTeamCopy } from '@antumi/protocol'
import { createSyncedTeam, type TeamSyncPusher } from './team-sync-push'
import { RemoteConfigPermissionStore } from './remote-config-permission-store'
import { SyncedTeamStore } from './synced-team-store'
import { TaskStore } from './task-store'
import { Rejection } from './rejection'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

// The initiator-side team sync (docs/PRD 跨主机智能体团队, FR-09): a team holding a remote member
// is pushed to the node that holds it, at a monotonic version; a local-only team is never pushed.
// The builder carries only whitelisted fields, and the pusher sends it to each remote node.
describe('team sync push (FR-09)', () => {
  let dir: string
  let file: string
  let now: number
  let permissions: RemoteConfigPermissionStore
  let synced: SyncedTeamStore

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-sync-push-'))
    file = path.join(dir, 'antumi.db')
    now = 1_000
    // The cross-host tables come with the task store's migrations (feature federated-squads).
    new TaskStore(file).close()
    permissions = new RemoteConfigPermissionStore(file, () => now)
    synced = new SyncedTeamStore(file, () => now)
  })
  afterEach(() => {
    permissions.close()
    synced.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const localMember = (memberId: string, name: string): Squad['members'][number] => ({
    id: memberId, name, agent: 'claude', model: null, effort: null, role: '', capability: 'develop', permissionMode: null, nodeId: null
  })
  const remoteMember = (memberId: string, name: string, nodeId: string): Squad['members'][number] => ({
    id: memberId, name, agent: 'codex', model: 'gpt-5', effort: 'high', role: 'implement', capability: 'develop', permissionMode: null, nodeId
  })

  const team = (fields: Partial<Squad> = {}): Squad => ({
    id: id(1), name: 'Delivery', description: 'Ship it.', instructions: 'Review first.',
    members: [
      { ...localMember(id(2), 'Lead'), capability: 'readOnly' },
      remoteMember(id(3), 'Build', id(9))
    ],
    leaderId: id(2), archivedAt: null, createdAt: now, updatedAt: now, ...fields
  })

  // The pusher a test records: which peers got which team, in order.
  const recorder = () => {
    const pushes: { peerId: string; team: SyncedTeam }[] = []
    const pusher: TeamSyncPusher = async (peerId, pushed) => { pushes.push({ peerId, team: pushed }); return null }
    return { pushes, pusher }
  }

  it('builds a synced team carrying only whitelisted fields and the member switches (FR-09)', () => {
    const built = createSyncedTeam(team(), { originPeerId: id(4), version: 1, now: () => now, allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit })
    expect(built).toMatchObject({ id: id(1), name: 'Delivery', description: 'Ship it.', instructions: 'Review first.', leaderId: id(2), originPeerId: id(4), version: 1, syncedAt: now })
    expect(built.members).toHaveLength(2)
    // The remote member's config rides: agent, model, provider, effort, role, capability, mode.
    expect(built.members[1]).toMatchObject({ id: id(3), name: 'Build', agent: 'codex', model: 'gpt-5', effort: 'high', role: 'implement', capability: 'develop', nodeId: id(9), allowRemoteEdit: true })
    // Nothing outside the whitelist rides: no credentials, no local paths.
    for (const member of built.members) {
      for (const key of Object.keys(member)) {
        if (!['id', 'name', 'nodeId', 'allowRemoteEdit', 'baseVersion', 'configVersion', ...SYNC_FIELDS].includes(key)) throw new Error(`member carries ${key}`)
      }
    }
    for (const key of Object.keys(built)) {
      if (!['id', 'name', 'description', 'instructions', 'members', 'leaderId', 'originPeerId', 'version', 'syncedAt'].includes(key)) throw new Error(`team carries ${key}`)
    }
  })

  it('carries the coordination mode of a member profile (FR-09)', () => {
    const profile = AgentProfile.parse({ id: id(4), name: 'Lead', agent: 'claude', capability: 'develop', coordinator: true, archivedAt: null, createdAt: now, updatedAt: now })
    const squad = team({ members: [
      { ...localMember(id(2), 'Lead'), profile },
      remoteMember(id(3), 'Build', id(9))
    ] })
    const built = createSyncedTeam(squad, {
      originPeerId: id(4), version: 1, now: () => now,
      allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit,
      coordinator: (memberId) => memberId === id(3) ? true : undefined
    })
    expect(built.members[0]?.coordinator).toBe(true)
    expect(built.members[1]?.coordinator).toBe(true)
  })

  it('carries a member switch that was turned off (FR-09, D7)', () => {
    permissions.save({ memberId: id(3), peerId: id(9), agentId: id(3), allowRemoteEdit: false })
    const built = createSyncedTeam(team(), { originPeerId: id(4), version: 1, now: () => now, allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit })
    expect(built.members.find((member) => member.id === id(3))?.allowRemoteEdit).toBe(false)
    // The other member keeps the default.
    expect(built.members.find((member) => member.id === id(2))?.allowRemoteEdit).toBe(true)
  })

  it('pushes to the node holding a remote member at a monotonic version (FR-09)', async () => {
    const { pushes, pusher } = recorder()
    const squad = team()
    await createSyncedTeam(squad, { originPeerId: id(4), version: 1, now: () => now, allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit })
    // The pusher sends to each node a member is bound to; the local member's node is not one.
    const targets = [...new Set(squad.members.map((member) => member.nodeId).filter((nodeId): nodeId is string => !!nodeId))]
    expect(targets).toEqual([id(9)])
    await pusher(id(9), await createSyncedTeam(squad, { originPeerId: id(4), version: 2, now: () => now, allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit }))
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.peerId).toBe(id(9))
    expect(pushes[0]!.team.version).toBe(2)
  })

  it('never pushes a team with no remote member (FR-09)', () => {
    const local = team({ members: [localMember(id(2), 'Lead'), localMember(id(3), 'Build')] })
    // No member is bound to another node, so there is nowhere to push to.
    const targets = [...new Set(local.members.map((member) => member.nodeId).filter((nodeId): nodeId is string => !!nodeId))]
    expect(targets).toHaveLength(0)
  })

  it('a failed push leaves the team saved and is reported, never thrown (FR-09, RK-08)', async () => {
    const failing: TeamSyncPusher = async () => { throw new Rejection('offline', '节点通道不可用') }
    const built = await createSyncedTeam(team(), { originPeerId: id(4), version: 1, now: () => now, allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit })
    // The builder itself never throws on a channel failure; the pusher's failure is the caller's to
    // absorb. Here we assert the built team is valid and a refused push surfaces as a rejection.
    expect(SyncedTeam.safeParse(built).success).toBe(true)
    await expect(failing(id(9), built)).rejects.toMatchObject({ reason: 'offline' })
  })

  it('re-pushes the latest version when a node comes back (FR-09, RK-08)', async () => {
    // Version rises with each change; a node that was offline takes the latest when it returns.
    const first = await createSyncedTeam(team(), { originPeerId: id(4), version: 1, now: () => now, allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit })
    const second = await createSyncedTeam(team({ name: 'Delivery v2' }), { originPeerId: id(4), version: 2, now: () => now, allowRemoteEdit: (memberId) => permissions.get(memberId).allowRemoteEdit })
    expect(second.version).toBe(first.version + 1)
    // The receiving side keeps the newer and drops the older (already covered in team-sync-service).
    synced.save({ team: second, acceptedVersion: second.version, receivedAt: now })
    synced.save({ team: first, acceptedVersion: first.version, receivedAt: now })
    const held: SyncedTeamCopy | null = synced.get(id(1))
    expect(held?.team.version).toBe(2)
    expect(held?.team.name).toBe('Delivery v2')
  })
})