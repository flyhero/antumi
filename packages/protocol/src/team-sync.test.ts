import { describe, expect, it } from 'vitest'
import {
  SyncedTeam, SyncedMember, isRemoteMember, syncableFields, syncFieldAllowed, nextSyncVersion,
  SYNC_FIELDS, OWNER_FIELDS, SYNC_VERSION_MAX
} from './team-sync'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

const member = (fields: Partial<SyncedMember> = {}): SyncedMember => SyncedMember.parse({
  id: id(1), name: 'Build', agent: 'codex', ...fields
})
const team = (fields: Partial<SyncedTeam> = {}): SyncedTeam => SyncedTeam.parse({
  id: id(2), name: 'Delivery', members: [member({ id: id(1) }), member({ id: id(3), name: 'Review', nodeId: id(9) })],
  leaderId: id(1), originPeerId: id(4), version: 1, syncedAt: 0, ...fields
})

describe('the synced team definition (FR-09)', () => {
  it('marks a member remote only where it names another node', () => {
    expect(isRemoteMember(member())).toBe(false)
    expect(isRemoteMember(member({ nodeId: id(9) }))).toBe(true)
  })

  it('defaults a member to allowing remote edits (D7)', () => {
    expect(member().allowRemoteEdit).toBe(true)
    expect(member({ allowRemoteEdit: false }).allowRemoteEdit).toBe(false)
  })

  it('takes a member\'s role, capability and permission mode tolerantly', () => {
    const parsed = member({ role: ' 写代码 ', capability: 'develop', permissionMode: 'someday' } as unknown as Partial<SyncedMember>)
    expect(parsed.role).toBe('写代码')
    expect(parsed.permissionMode).toBeNull()
  })

  it('holds a team to its leader and at least two members', () => {
    expect(SyncedTeam.safeParse({ ...team(), leaderId: id(9) }).success).toBe(false)
    expect(SyncedTeam.safeParse({ ...team(), members: [member({ id: id(1) })] }).success).toBe(false)
  })

  it('never lets a remote member lead a synced team (FR-02/D8④)', () => {
    const teamWithRemoteLeader = {
      ...team(),
      leaderId: id(3),
      members: [member({ id: id(1) }), member({ id: id(3), name: 'Remote', nodeId: id(9) })]
    }
    const parsed = SyncedTeam.safeParse(teamWithRemoteLeader)
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      expect(issue && 'params' in issue ? issue.params : undefined).toMatchObject({ reason: 'squad-leader-remote' })
    }
  })

  it('bounds the version', () => {
    expect(SyncedTeam.safeParse({ ...team(), version: 0 }).success).toBe(false)
    expect(SyncedTeam.safeParse({ ...team(), version: SYNC_VERSION_MAX + 1 }).success).toBe(false)
  })
})

describe('the sync field whitelist (FR-09/十一)', () => {
  it('names the fields a member config may take across the wire', () => {
    expect([...SYNC_FIELDS]).toEqual(['agent', 'model', 'modelProvider', 'effort', 'role', 'capability', 'permissionMode', 'coordinator'])
  })

  it('refuses anything else, credentials included', () => {
    for (const field of ['token', 'apiKey', 'secret', 'sessionHistory', 'credentials', 'path', 'instructions', 'name', 'id']) {
      expect(syncFieldAllowed(field), field).toBe(false)
    }
    for (const field of SYNC_FIELDS) expect(syncFieldAllowed(field), field).toBe(true)
  })

  it('leaves the owner\'s own fields out of what the initiator pushes', () => {
    expect([...OWNER_FIELDS]).toEqual(['role'])
    expect(syncableFields()).not.toContain('role')
    expect(syncableFields()).toEqual(['agent', 'model', 'modelProvider', 'effort', 'capability', 'permissionMode', 'coordinator'])
  })
})

describe('the sync version (FR-09, RK-08)', () => {
  it('keeps the greater version and drops the older', () => {
    expect(nextSyncVersion(3, 5)).toBe(5)
    expect(nextSyncVersion(5, 3)).toBe(5)
    expect(nextSyncVersion(4, 4)).toBe(4)
  })
})