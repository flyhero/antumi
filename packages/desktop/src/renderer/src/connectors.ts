import { agentDescriptor, type AgentKind, type ConnectorInfo, type Environment } from '@antumi/protocol'
import { useCore } from './core-store'
import { getLocale } from './i18n'
import { agentLabel } from './labels'

export function connectorLabel(info: ConnectorInfo): string {
  return getLocale() === 'en' ? info.labelEn ?? info.label : info.label
}

// An agent's name, or that of the connector standing for it.
export function agentDisplayLabel(kind: AgentKind, connector: ConnectorInfo | null): string {
  return connector ? connectorLabel(connector) : agentLabel(kind)
}

const connectorIn = (kind: AgentKind | null | undefined, environment: Environment | null, backend: string | null | undefined): ConnectorInfo | null =>
  kind && backend && agentDescriptor(kind).dynamicBackends ? environment?.connectors?.find((each) => each.id === backend) ?? null : null

// The connector a conversation or stage ran on; null for every other agent, and one since removed.
export function useConnector(kind: AgentKind | null | undefined, backend: string | null | undefined): ConnectorInfo | null {
  return useCore((s) => connectorIn(kind, s.environment, backend))
}

// The one a new conversation would run on.
export function activeConnector(kind: AgentKind, environment: Environment | null): ConnectorInfo | null {
  return connectorIn(kind, environment, environment?.checks.find((check) => check.tool === kind)?.runtime?.active)
}

export type AgentNames = { label: (kind: AgentKind) => string; icon: (kind: AgentKind) => string | undefined }

// How the agents new work can go to are shown: by the connector it would start, for that kind.
export function useNewAgentNames(): AgentNames {
  const environment = useCore((s) => s.environment)
  return {
    label: (kind) => agentDisplayLabel(kind, activeConnector(kind, environment)),
    icon: (kind) => activeConnector(kind, environment)?.icon
  }
}
