import {
  AGENT_KINDS,
  agentReadiness,
  providerEndpoint,
  providerRouteKey,
  type AgentKind,
  type Environment,
  type ModelProvider,
  type WikiModelChoice
} from '@antumi/protocol'
import { adapterOf } from '../agents'
import type { DanmakuRoutes } from '../danmaku-route'
import type { QuickProvider, QuickRequests, QuickTracking } from '../quick-request'
import { Rejection } from '../rejection'
import { EMPTY_BASELINE } from '../small-model-store'
import type { WikiModelRunOptions, WikiModelRunner } from './wiki-maintainer'

const WIKI_TIMEOUT_MS = 120_000
const WIKI_MAX_TOKENS = 8_192

export function availableWikiSummaryAgents(disabledAgents: readonly AgentKind[]): AgentKind[] {
  return AGENT_KINDS.filter((agent) => {
    if (disabledAgents.includes(agent)) return false
    const adapter = adapterOf(agent)
    return Boolean(adapter.quick || adapter.driverQuick)
  })
}

function buildDirectProviderCall(
  resolved: { provider: ModelProvider; apiKey: string },
  preferredModel?: string
): { agent: AgentKind; request: QuickProvider } | null {
  const { provider, apiKey } = resolved
  const candidates: AgentKind[] = [...provider.agents, ...AGENT_KINDS]
  const seen = new Set<AgentKind>()
  for (const agent of candidates) {
    if (seen.has(agent)) continue
    seen.add(agent)
    const endpoint = providerEndpoint(provider, agent)
    if (!endpoint) continue
    const model = preferredModel || provider.smallModel || provider.models[0]?.id
    if (!model) continue
    const routeKey = providerRouteKey(provider.id, endpoint)
    return {
      agent,
      request: {
        endpoint,
        apiKey,
        model,
        routeKey,
        ...(provider.headers && Object.keys(provider.headers).length > 0 ? { headers: provider.headers } : {})
      }
    }
  }
  return null
}

export type WikiModelRunnerDeps = {
  quick: QuickRequests
  routes: DanmakuRoutes
  environment: () => Pick<Environment, 'checks' | 'detectedAgents'> | null
  disabledAgents: () => readonly AgentKind[]
  providers: () => readonly ModelProvider[]
  resolveProvider: (id: string) => { provider: ModelProvider; apiKey: string } | null
  smallJobModel: (agent: AgentKind) => string | undefined
}

// Resilient Wiki summary model runner:
// - explicit provider: calls the provider HTTP API directly (even if smallJobs is off for titles/danmaku)
// - explicit agent: requires adapter.quick or adapter.driverQuick, with a clear Chinese hint otherwise
// - auto: prefers DanmakuRoutes (signed-in quick agents -> providers), then falls back to any keyed
//   provider directly and finally any ready driverQuick agent (such as Antigravity).
export function createWikiModelRunner(deps: WikiModelRunnerDeps): WikiModelRunner {
  return async (choice: WikiModelChoice, prompt: string, options?: WikiModelRunOptions) => {
    const signal = options?.signal
    if (signal?.aborted) {
      throw new Rejection('quick-cancelled', '汇总任务已取消')
    }
    // Repo-level Wiki maintenance outlives any single originating conversation, so omit conversationId
    // from SmallModelStore accounting to avoid deleting a conversation truncating in-flight Wiki cost logs.
    const tracking: QuickTracking = {
      kind: 'wiki',
      conversationId: null,
      baseline: () => EMPTY_BASELINE
    }
    const commonOpts = {
      ownLane: true,
      timeoutMs: WIKI_TIMEOUT_MS,
      maxTokens: WIKI_MAX_TOKENS,
      ...(signal ? { signal } : {})
    }

    if (choice.mode === 'provider') {
      const resolved = deps.resolveProvider(choice.providerId)
      if (!resolved) {
        throw new Rejection('model-provider-unavailable', '所选模型服务商不存在或未配置 API Key，请在「设置 → 项目 Wiki」重新选择汇总模型。')
      }
      const direct = buildDirectProviderCall(resolved, choice.model)
      if (!direct) {
        throw new Rejection('model-provider-agent-unsupported', `服务商「${resolved.provider.name}」未配置可用模型或接口地址，请检查该服务商设置。`)
      }
      return deps.quick.ask(direct.agent, prompt, direct.request.model, tracking, direct.request, commonOpts)
    }

    if (choice.mode === 'agent') {
      if (deps.disabledAgents().includes(choice.agent)) {
        throw new Rejection(
          'model-provider-unavailable',
          `汇总 Agent「${choice.agent}」已被禁用，请在「设置 → 项目 Wiki」重新启用或改选其他汇总模型。`
        )
      }
      const adapter = adapterOf(choice.agent)
      if (!adapter.quick && !adapter.driverQuick) {
        const supported = availableWikiSummaryAgents(deps.disabledAgents()).join(' / ')
        throw new Rejection(
          'quick-unsupported',
          `${choice.agent} 暂不支持后台单次汇总请求；请在「设置 → 项目 Wiki」把汇总模型切换为「自动选择」、任意已配置 API Key 的模型服务商，或支持单次请求的 Agent（${supported || '无'}）。`
        )
      }
      const model = choice.model ?? deps.smallJobModel(choice.agent)
      return deps.quick.ask(choice.agent, prompt, model, tracking, undefined, {
        ...commonOpts,
        allowDriver: true
      })
    }

    // Auto mode: try routes in priority order, deduplicating providers and preserving real call errors
    // so transient network/quota/timeout errors are never misreported as 'model unsupported'.
    const triedProviderIds = new Set<string>()
    let lastError: unknown = null

    // 1) DanmakuRoutes auto (signed-in quick agent -> keyed provider with smallJobs)
    let autoRoute: ReturnType<DanmakuRoutes['resolve']> | null = null
    try {
      autoRoute = deps.routes.resolve({})
    } catch {
      autoRoute = null
    }
    if (autoRoute) {
      if (autoRoute.provider?.id) triedProviderIds.add(autoRoute.provider.id)
      try {
        return await deps.quick.ask(autoRoute.agent, prompt, autoRoute.model, tracking, autoRoute.provider?.request, commonOpts)
      } catch (error) {
        if (signal?.aborted) throw error
        lastError = error
      }
    }

    // 2) Direct keyed ModelProvider fallback (skips providers already attempted in step 1, continues on failure)
    for (const provider of deps.providers()) {
      if (signal?.aborted) throw new Rejection('quick-cancelled', '汇总任务已取消')
      if (!provider.hasKey || triedProviderIds.has(provider.id)) continue
      const resolved = deps.resolveProvider(provider.id)
      if (!resolved) continue
      const direct = buildDirectProviderCall(resolved)
      if (!direct) continue
      triedProviderIds.add(provider.id)
      try {
        return await deps.quick.ask(direct.agent, prompt, direct.request.model, tracking, direct.request, commonOpts)
      } catch (error) {
        if (signal?.aborted) throw error
        lastError = error
      }
    }

    // 3) Ready driverQuick agent fallback (e.g. Antigravity), continuing across ready agents on failure
    const disabled = deps.disabledAgents()
    const env = deps.environment()
    const providers = deps.providers()
    for (const agent of AGENT_KINDS) {
      if (signal?.aborted) throw new Rejection('quick-cancelled', '汇总任务已取消')
      if (disabled.includes(agent)) continue
      if (!adapterOf(agent).driverQuick) continue
      const readiness = agentReadiness(agent, env, disabled, providers)
      if (readiness.state !== 'ready' && readiness.state !== 'authorize-on-use' && readiness.state !== 'unknown-auth') continue
      try {
        return await deps.quick.ask(agent, prompt, deps.smallJobModel(agent), tracking, undefined, {
          ...commonOpts,
          allowDriver: true
        })
      } catch (error) {
        if (signal?.aborted) throw error
        lastError = error
      }
    }

    if (lastError !== null) {
      throw lastError
    }

    throw new Rejection(
      'quick-unsupported',
      '没有可用于项目 Wiki 汇总的模型：请在「设置 → 模型提供商」配置带 API Key 的服务商，或登录支持后台单次请求的 Agent（Claude Code / Codex / Cursor / TRAE / Antigravity）。'
    )
  }
}
