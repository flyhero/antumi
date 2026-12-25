import { agentCliOwner, type AgentKind } from '@antumi/protocol'
import { Rejection } from './rejection'

// Short-lived CLI calls live in core; persistent processes are also guarded by the daemon.
export class AgentCliAccess {
  private readonly readers = new Map<AgentKind, number>()
  private readonly maintenance = new Set<AgentKind>()

  blocked(agent: AgentKind): boolean { return this.maintenance.has(agentCliOwner(agent)) }

  async use<T>(agent: AgentKind, run: () => Promise<T>): Promise<T> {
    if (this.blocked(agent)) throw new Rejection('agent-cli-maintenance-running')
    const owner = agentCliOwner(agent)
    this.readers.set(owner, (this.readers.get(owner) ?? 0) + 1)
    try { return await run() } finally { this.readers.set(owner, (this.readers.get(owner) ?? 1) - 1) }
  }

  reserve(agent: AgentKind): () => void {
    if (this.maintenance.size) throw new Rejection('agent-cli-maintenance-running')
    const owner = agentCliOwner(agent)
    if (this.readers.get(owner)) throw new Rejection('agent-cli-active')
    this.maintenance.add(owner)
    return () => this.maintenance.delete(owner)
  }
}
export const agentCliAccess = new AgentCliAccess()
