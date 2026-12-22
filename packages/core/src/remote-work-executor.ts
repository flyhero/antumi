import type { RemoteWorkDispatch } from '@antumi/protocol'
import { Rejection } from './rejection'

// The checks an executor holds a dispatched work to before it takes it (docs/PRD 跨主机智能体团队,
// FR-03): the peer is paired and not revoked, the agent the work names exists on this node, and the
// repository the work is about exists here and is a git checkout. A check that fails settles the
// work with the protocol's own reason, never the executor's path or detail (FR-07). Idempotence
// under the ref is not a check but the taking itself: a ref already taken returns the work it made,
// never a second session (FR-03). An older dispatch carries no agent or repository; those checks
// are skipped and the executor falls back to its own judgement (FR-08).
export type RemoteDispatchDeps = {
  // Whether the peer the work came from is paired and not revoked.
  peerPaired: boolean
  // Whether the agent the work names exists on this node.
  agentExists: boolean
  // Whether the repository the work is about exists on this node.
  repoExists: boolean
  // Whether that repository is a git checkout.
  repoIsGit: boolean
}

export function checkRemoteDispatch(dispatch: RemoteWorkDispatch, deps: RemoteDispatchDeps): void {
  if (!deps.peerPaired) throw new Rejection('node-revoked', '来源节点未互信，不能受理该工作')
  if (dispatch.agent !== undefined && !deps.agentExists) throw new Rejection('agent-missing', '指定的智能体在本节点不存在')
  if (dispatch.repoPath !== undefined) {
    if (!deps.repoExists) throw new Rejection('project-missing', '指定的仓库在本节点不存在')
    if (!deps.repoIsGit) throw new Rejection('project-not-git', '指定的仓库不是 Git 仓库')
  }
}