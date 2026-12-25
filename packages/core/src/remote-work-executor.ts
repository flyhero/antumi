import path from 'node:path'
import type { RemoteWorkDispatch } from '@antumi/protocol'
import { Rejection } from './rejection'

// The checks an executor holds a dispatched work to before it takes it (docs/PRD 跨主机智能体团队,
// FR-03/HC-02): the peer is paired and not revoked, the agent the work names exists on this node, and
// the repository the work is about is one this node declared via projects.list, exists here, is a
// git checkout and has a clean working tree. A check that fails settles the work with the protocol's
// own reason, never the executor's path or detail (FR-07). Idempotence under the ref is not a check
// but the taking itself: a ref already taken returns the work it made, never a second session
// (FR-03). An older dispatch carries no agent or repository; those checks are skipped and the
// executor falls back to its own judgement (FR-08).
export type RemoteDispatchDeps = {
  // Whether the peer the work came from is paired and not revoked.
  peerPaired: boolean
  // Whether the agent the work names exists on this node.
  agentExists: boolean
  // Whether the repository the work is about exists on this node.
  repoExists: boolean
  // Whether that repository is a git checkout.
  repoIsGit: boolean
  // The project paths this node declared to paired nodes via projects.list (HC-02).
  declaredProjects?: readonly string[]
  // Whether the selected checkout has no uncommitted or untracked files (HC-02).
  repoClean?: boolean
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

// Returns the resolved repository path on this node, or undefined when the dispatch named none and
// this node declared no projects (an older dispatch, FR-08).
export function checkRemoteDispatch(dispatch: RemoteWorkDispatch, deps: RemoteDispatchDeps): string | undefined {
  if (!deps.peerPaired) throw new Rejection('node-revoked', '来源节点未互信，不能受理该工作')
  if (dispatch.agent !== undefined && !deps.agentExists) throw new Rejection('agent-missing', '指定的智能体在本节点不存在')
  let resolved = dispatch.repoPath
  if (deps.declaredProjects !== undefined) {
    const declared = deps.declaredProjects
    if (resolved === undefined) {
      if (declared.length === 0) throw new Rejection('project-missing', '本节点未声明可承接的项目')
      if (declared.length > 1) throw new Rejection('project-ambiguous', '远端声明了多个项目，请指定仓库路径')
      resolved = declared[0]
    } else if (!declared.some((project) => samePath(project, resolved!))) {
      throw new Rejection('project-missing', '指定的仓库不在本节点声明的项目列表内')
    }
  }
  if (resolved !== undefined) {
    if (!deps.repoExists) throw new Rejection('project-missing', '指定的仓库在本节点不存在')
    if (!deps.repoIsGit) throw new Rejection('project-not-git', '指定的仓库不是 Git 仓库')
    if (deps.repoClean === false) throw new Rejection('project-dirty', '远端项目工作区不干净，请先清理或提交')
  }
  return resolved
}
