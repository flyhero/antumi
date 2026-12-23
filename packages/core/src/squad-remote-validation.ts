import type { Squad } from '@antumi/protocol'
import { Rejection } from './rejection'

// The check a team's remote members are held to at save time (docs/PRD 跨主机智能体团队, FR-02):
// the node a remote member is bound to must be paired and not revoked. A team with no remote
// member passes without any check. The save is refused with the reason, never silently. Whether
// the agent the member names exists on that node is the executor's check when the work arrives
// (FR-03), not the initiator's at save time — the initiator holds no copy of the remote node's
// agent profiles.
export type RemoteMemberDeps = {
  // The pairing record for a member's nodeId (the peer record's own id), null when no paired node
  // holds it or it was revoked.
  peerById: (id: string) => { id: string; nodeId: string } | null
}

export function checkRemoteMembers(squad: Squad, deps: RemoteMemberDeps): void {
  for (const member of squad.members) {
    if (!member.nodeId) continue
    const peer = deps.peerById(member.nodeId)
    if (!peer) throw new Rejection('peer-not-paired', `成员「${member.name}」绑定的节点未互信，不能保存`)
  }
}
