import { AGENT_KINDS, agentsUsingCli, type AgentCliStatus, type AgentKind } from '@antumi/protocol'

type CliStatuses = Partial<Record<AgentKind, AgentCliStatus>>

// Checking all agents may finish after an upgrade's newer notifications already arrived.
export function mergeCliStatuses(current: CliStatuses, incoming: readonly AgentCliStatus[]): CliStatuses {
  const next = { ...current }
  for (const status of incoming) {
    if (status.revision >= (next[status.agent]?.revision ?? -1)) next[status.agent] = status
  }
  return withSharedUpgrades(next)
}

// An older core tells only the agent that ran the upgrade that the CLI it shares is up to date.
function withSharedUpgrades(statuses: CliStatuses): CliStatuses {
  const next = { ...statuses }
  for (const kind of AGENT_KINDS) {
    const status = statuses[kind]
    if (status?.availability !== 'available') continue
    for (const other of agentsUsingCli(kind)) {
      const fresher = statuses[other]
      if (fresher?.availability !== 'current' || (fresher.checkedAt ?? 0) <= (status.checkedAt ?? 0)) continue
      const { currentVersion, latestVersion, availability, checkedAt, compatibility } = fresher
      next[kind] = { ...status, currentVersion, latestVersion, availability, checkedAt, compatibility }
    }
  }
  return next
}
