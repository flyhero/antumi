import { describe, expect, it } from 'vitest'
import { Squad, type SquadFields } from '@antumi/protocol'
import { checkRemoteMembers } from './squad-remote-validation'
import { Rejection } from './rejection'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

// FR-02 (docs/PRD 跨主机智能体团队): a team holding a remote member is checked at save time —
// the node it is bound to must be paired and not revoked. A team with no remote member passes
// without any check. Whether the agent exists on that node is the executor's check when the work
// arrives (FR-03), not the initiator's at save time.
describe('squad remote member validation (FR-02)', () => {
  const fields = (members: SquadFields['members']): SquadFields => ({
    name: 'Delivery', description: '', instructions: '', members, leaderId: members[0]!.id
  })
  type Member = SquadFields['members'][number]
  const local: Member = { id: id(1), name: 'Lead', agent: 'claude', capability: 'readOnly' }
  const remote: Member = { id: id(2), name: 'Build', agent: 'codex', capability: 'develop', nodeId: id(9) }

  // The check a test stands in: which node ids are paired.
  const deps = (paired: string[]) => ({
    peerById: (peerId: string) => (paired.includes(peerId) ? { id: peerId, nodeId: `node-${peerId}` } : null)
  })

  it('passes a team with no remote member without any check (FR-02)', () => {
    const squad = Squad.parse({ ...fields([local, { ...local, id: id(3), name: 'Dev' }]), id: id(1), archivedAt: null, createdAt: 0, updatedAt: 0 })
    expect(() => checkRemoteMembers(squad, deps([]))).not.toThrow()
  })

  it('passes a remote member whose node is paired (FR-02)', () => {
    const squad = Squad.parse({ ...fields([local, remote]), id: id(1), archivedAt: null, createdAt: 0, updatedAt: 0 })
    expect(() => checkRemoteMembers(squad, deps([id(9)]))).not.toThrow()
  })

  it('refuses a remote member whose node is not paired (FR-02)', () => {
    const squad = Squad.parse({ ...fields([local, remote]), id: id(1), archivedAt: null, createdAt: 0, updatedAt: 0 })
    expect(() => checkRemoteMembers(squad, deps([]))).toThrow(Rejection)
    try { checkRemoteMembers(squad, deps([])) } catch (error) {
      expect((error as Rejection).reason).toBe('peer-not-paired')
    }
  })

  it('refuses a remote member whose node was revoked (FR-02)', () => {
    const squad = Squad.parse({ ...fields([local, remote]), id: id(1), archivedAt: null, createdAt: 0, updatedAt: 0 })
    // A revoked node reads as not paired: the member may not be saved against it.
    expect(() => checkRemoteMembers(squad, deps([]))).toThrow(Rejection)
  })

  it('checks every remote member, not just the first (FR-02)', () => {
    const second = { ...remote, id: id(3), name: 'Build2', nodeId: id(10) }
    const squad = Squad.parse({ ...fields([local, remote, second]), id: id(1), archivedAt: null, createdAt: 0, updatedAt: 0 })
    // The first node is paired but the second is not: the save is refused for the second.
    expect(() => checkRemoteMembers(squad, deps([id(9)]))).toThrow(Rejection)
    try { checkRemoteMembers(squad, deps([id(9)])) } catch (error) {
      expect((error as Rejection).reason).toBe('peer-not-paired')
    }
  })
})