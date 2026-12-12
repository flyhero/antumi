import { useCallback, useEffect, useRef, useState } from 'react'
import { activeAccount, agentDescriptor, type AgentKind, type ChatCatalog, type ChatModel, type ModelProvider } from '@antumi/protocol'
import { useCore } from './core-store'
import { catalogKey } from './model-provider-choice'

// A model and effort picked for an agent to start in; absent is its default.
export type ModelChoice = { model?: string; effort?: string }

export type AgentCatalogState = {
  catalog: ChatCatalog | null | undefined
  refreshing: boolean
  // The last manual refresh found no models, so the list shown is the one from before it.
  refreshFailed: boolean
  refresh?: () => void
}

// The models an agent offers, or a model provider offers it: re-asked whenever the caller opens,
// switches agent/provider or reconnects while keeping the last known list visible. Native agents
// on cores with `chat-catalog-refresh` also expose a manual refresh that probes the CLI directly.
// A native agent answers null when its CLI could not be asked, so that keeps the list it had; a
// provider's null means it no longer serves the agent.
export function useAgentCatalogState(agent: AgentKind | null, enabled: boolean, provider: ModelProvider | null = null, selected?: string | null): AgentCatalogState {
  const rpc = useCore((s) => s.rpc)
  const [catalogs, setCatalogs] = useState<Record<string, ChatCatalog | null>>({})
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const refreshingRef = useRef(false)
  const seqRef = useRef(0)
  const providerId = selected === undefined ? provider?.id : selected
  const account = useCore((s) => agent && !providerId && agentDescriptor(agent).capabilities.serviceTiers ? activeAccount(s.accounts, agent) : null)
  const key = agent ? selected && !provider ? `${agent}|${selected}` : account ? `${catalogKey(agent, provider)}|${account}` : catalogKey(agent, provider) : null
  const canRefresh = Boolean(enabled && agent && !providerId && rpc?.features.includes('chat-catalog-refresh'))

  const requestCatalog = useCallback((forceRefresh: boolean) => {
    if (!agent || !key || !rpc || !enabled) return
    if (forceRefresh && (!canRefresh || refreshingRef.current)) return
    const seq = ++seqRef.current
    setRefreshFailed(false)
    if (forceRefresh) {
      refreshingRef.current = true
      setRefreshing(true)
    }
    const settle = (catalog: ChatCatalog | null) => {
      if (seqRef.current !== seq) return
      setCatalogs((known) => (catalog === null && !providerId && known[key] ? known : { ...known, [key]: catalog }))
      if (forceRefresh) {
        refreshingRef.current = false
        setRefreshing(false)
        setRefreshFailed(catalog === null)
      }
    }
    rpc.call('conversations.chatCatalog', {
      agent,
      ...(providerId ? { modelProvider: providerId } : {}),
      ...(forceRefresh ? { refresh: true } : {})
    }).then(settle, () => settle(null))
  }, [agent, key, providerId, rpc, enabled, canRefresh])

  useEffect(() => {
    seqRef.current += 1
    refreshingRef.current = false
    setRefreshing(false)
    setRefreshFailed(false)
    if (!agent || !key || !rpc || !enabled) return
    requestCatalog(false)
    return () => {
      seqRef.current += 1
      refreshingRef.current = false
    }
  }, [agent, key, providerId, rpc, enabled, requestCatalog])

  const refresh = useCallback(() => { requestCatalog(true) }, [requestCatalog])
  return {
    catalog: key ? catalogs[key] : null,
    refreshing,
    refreshFailed,
    refresh: canRefresh ? refresh : undefined
  }
}

// The models an agent offers, or a model provider offers it: undefined while loading, null when none.
export function useAgentCatalog(agent: AgentKind | null, enabled: boolean, provider: ModelProvider | null = null, selected?: string | null): ChatCatalog | null | undefined {
  return useAgentCatalogState(agent, enabled, provider, selected).catalog
}

export function useProviderCatalogState(agent: AgentKind | null, selected: string | null | undefined, enabled = true): AgentCatalogState {
  const provider = useCore((state) => state.modelProviders.find((each) => each.id === selected) ?? null)
  return useAgentCatalogState(agent, enabled, provider, selected ?? null)
}

export function useProviderCatalog(agent: AgentKind | null, selected: string | null | undefined, enabled = true) {
  return useProviderCatalogState(agent, selected, enabled).catalog
}

export type ResolvedModel = {
  defaultModel: ChatModel | undefined
  // The model it will run: the one picked, else the default.
  model: ChatModel | undefined
  // The one picked, when the catalog lists it; undefined is the default.
  modelId: string | undefined
  efforts: readonly string[]
  effort: string | undefined
}

// A choice as the catalog can take it: a model it lists, an effort that model takes.
export function resolveModel(catalog: ChatCatalog | null | undefined, choice: ModelChoice): ResolvedModel {
  const defaultModel = catalog?.models.find((each) => each.isDefault)
  const picked = catalog?.models.find((each) => each.id === choice.model)
  const model = picked ?? defaultModel
  const efforts = model?.efforts ?? []
  return {
    defaultModel,
    model,
    modelId: picked?.id,
    efforts,
    effort: choice.effort && efforts.includes(choice.effort) ? choice.effort : undefined
  }
}
