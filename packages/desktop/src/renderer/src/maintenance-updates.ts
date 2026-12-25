import { useEffect } from 'react'
import { AGENT_KINDS, agentCliOwner, agentsUsingCli, type AgentCliStatus, type AgentKind, type RpcConnection } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { mergeCliStatuses } from './agent-cli-state'
import { receivePlugins, useCore, useHostKey } from './core-store'
import { setHostPreference, useHostPreferences, type HostPreferences } from './host-preferences'
import { coreOf, perHost } from './hosts'
import { createPerHostStore } from './per-host-store'

export const useMaintenanceUpdates = createPerHostStore<{ checking: boolean; error: string | null }>(() => ({ checking: false, error: null }))
const checkingOf = perHost((): { rpc: RpcConnection | null } => ({ rpc: null }))

type IgnoredVersions = HostPreferences['ignoredAgentUpdates']

export function agentUpdateOffered(status: AgentCliStatus, ignored?: IgnoredVersions): boolean {
  return status.availability === 'available' && !agentsUsingCli(status.agent).some((kind) => ignored?.[kind] === status.latestVersion)
}

// Keep a running upgrade visible even if its version was ignored. A previous core may
// report it only on the agent that started it.
export function cliUpdates(statuses: Partial<Record<AgentKind, AgentCliStatus>>, ignored?: IgnoredVersions, kinds: readonly AgentKind[] = AGENT_KINDS) {
  const updates = new Map<AgentKind, AgentCliStatus>()
  for (const kind of kinds) {
    const status = statuses[kind]
    if (!status) continue
    const owner = agentCliOwner(kind)
    const previous = updates.get(owner)
    if (previous?.phase === 'starting' || previous?.phase === 'running') continue
    if (status.phase === 'starting' || status.phase === 'running' || (!previous && agentUpdateOffered(status, ignored))) updates.set(owner, status)
  }
  return updates
}

export function ignoreAgentUpdate(host: HostKey, agent: AgentKind, version: string): void {
  const { ignoredAgentUpdates } = useHostPreferences.of(host).getState()
  const next = { ...ignoredAgentUpdates }
  for (const kind of agentsUsingCli(agent)) next[kind] = version
  setHostPreference(host, 'ignoredAgentUpdates', next)
}

export async function checkMaintenanceUpdates(host: HostKey, refresh = false): Promise<void> {
  const rpc = coreOf(host).getState().rpc
  const checking = checkingOf(host)
  if (!rpc || checking.rpc === rpc) return
  checking.rpc = rpc
  useMaintenanceUpdates.of(host).setState({ checking: true, error: null })
  try {
    const results = await Promise.allSettled([
      rpc.features.includes('agent-cli-maintenance') ? rpc.call('system.agentCliStatus', { refresh }).then((statuses) => {
        if (coreOf(host).getState().rpc === rpc) coreOf(host).setState((s) => ({ agentCli: mergeCliStatuses(s.agentCli, statuses) }))
      }) : undefined,
      rpc.features.includes('plugin-update-check') && !coreOf(host).getState().pluginsState?.unreadable ? rpc.call('plugins.checkUpdates', { refresh }).then((plugins) => {
        if (coreOf(host).getState().rpc === rpc) receivePlugins(host, plugins)
      }) : undefined
    ])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  } catch (error) {
    if (coreOf(host).getState().rpc === rpc) useMaintenanceUpdates.of(host).setState({ error: error instanceof Error ? error.message : String(error) })
  } finally {
    if (checking.rpc === rpc) {
      checking.rpc = null
      useMaintenanceUpdates.of(host).setState({ checking: false })
    }
  }
}

// Only the workspace subscribes, so panel windows never start another polling loop.
export function useMaintenancePolling(): void {
  const host = useHostKey()
  const rpc = useCore((s) => s.rpc)
  useEffect(() => {
    if (!rpc) return
    const first = setTimeout(() => void checkMaintenanceUpdates(host), 8000)
    const interval = setInterval(() => void checkMaintenanceUpdates(host), 60 * 60_000)
    return () => { clearTimeout(first); clearInterval(interval) }
  }, [rpc, host])
}
