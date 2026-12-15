import { useMemo } from 'react'
import { AGENT_KINDS, agentReadiness, providerEndpoint, type AgentKind, type WikiModelChoice } from '@antumi/protocol'
import { useProviderCatalog } from '../agent-models'
import { showError, useCore } from '../core-store'
import { t } from '../i18n'
import { detectedAgents } from '../installed-agents'
import { agentLabel } from '../labels'
import { usePreferences } from '../preferences'
import { ChatPicker, type PickerOption } from '../components/ChatPicker'
import { AgentIcon } from '../components/icons'
import { useWikiStore } from './wiki-store'

const INHERIT = '__inherit__'
const AUTO = 'auto'

// Reusable summary-model selector matching Antumi's native ChatPicker look.
// Users may choose auto, any configured model provider + model, or any ready agent + model.
export function WikiModelPicker({
  value,
  allowInherit = false,
  onChange
}: {
  value: WikiModelChoice | null
  allowInherit?: boolean
  onChange: (next: WikiModelChoice | null) => void
}) {
  const modelProviders = useCore((s) => s.modelProviders)
  const environment = useCore((s) => s.environment)
  const disabledAgents = usePreferences((s) => s.disabledAgents)
  const availableAgents = useWikiStore((s) => s.availableAgents)

  const selectedProvider = value?.mode === 'provider'
    ? modelProviders.find((item) => item.id === value.providerId) ?? null
    : null
  const catalogAgent: AgentKind | null = value?.mode === 'agent'
    ? value.agent
    : selectedProvider?.agents[0] ?? null
  const catalogProviderId = value?.mode === 'provider' ? value.providerId : null
  const modelCatalog = useProviderCatalog(catalogAgent, catalogProviderId, Boolean(value && value.mode !== 'auto'))

  const routeOptions = useMemo<PickerOption[]>(() => {
    const list: PickerOption[] = []
    if (allowInherit) {
      list.push({ value: INHERIT, label: t('ProjectWiki.inheritGlobal') })
    }
    list.push({ value: AUTO, label: t('ProjectWiki.modelAuto'), description: t('ProjectWiki.modelAutoHint') })
    for (const provider of modelProviders) {
      if (!provider.hasKey) continue
      const hasUsableEndpoint = [...provider.agents, ...AGENT_KINDS].some((agent) => Boolean(providerEndpoint(provider, agent)))
      if (!hasUsableEndpoint) continue
      const defModelId = provider.smallModel || provider.models[0]?.id
      if (!defModelId) continue
      const defModel = provider.models.find((m) => m.id === defModelId)?.label ?? defModelId
      list.push({
        value: `provider:${provider.id}`,
        label: t('Danmaku.providerOption', { name: provider.name }),
        ...(defModel ? { description: defModel } : {})
      })
    }
    if (value?.mode === 'provider' && !list.some((opt) => opt.value === `provider:${value.providerId}`)) {
      const stale = modelProviders.find((item) => item.id === value.providerId)
      const missingModels = Boolean(stale && stale.hasKey && !(stale.smallModel || stale.models[0]?.id))
      list.push({
        value: `provider:${value.providerId}`,
        label: stale ? t('Danmaku.providerOption', { name: stale.name }) : value.providerId,
        description: missingModels ? t('ProjectWiki.providerNoModels') : t('ProjectWiki.modelUnavailable')
      })
    }
    const installed = environment ? detectedAgents(environment) : null
    const supported = new Set<AgentKind>(availableAgents)
    const agents = availableAgents.filter((agent) =>
      !disabledAgents.includes(agent) && (!installed || installed.includes(agent))
    )
    if (value?.mode === 'agent' && !agents.includes(value.agent)) agents.push(value.agent)
    for (const agent of agents) {
      const canSummarize = supported.has(agent)
      const readiness = agentReadiness(agent, environment, disabledAgents, modelProviders)
      const ready = readiness.state === 'ready' || readiness.state === 'authorize-on-use' || readiness.state === 'unknown-auth'
      list.push({
        value: `agent:${agent}`,
        label: agentLabel(agent),
        description: !canSummarize
          ? t('ProjectWiki.unsupportedForSummary')
          : ready
          ? t('ProjectWiki.ready')
          : t('ProjectWiki.notReady'),
        icon: <AgentIcon agent={agent} />
      })
    }
    return list
  }, [allowInherit, availableAgents, disabledAgents, environment, modelProviders, value])

  const routeValue = value === null
    ? (allowInherit ? INHERIT : AUTO)
    : value.mode === 'auto'
    ? AUTO
    : value.mode === 'provider'
    ? `provider:${value.providerId}`
    : `agent:${value.agent}`

  const modelOptions = useMemo<PickerOption[]>(() => {
    if (!value || value.mode === 'auto') return []
    const items: PickerOption[] = value.mode === 'agent'
      ? [{ value: '', label: t('ProjectWiki.agentDefaultModel') }]
      : []
    const catalogModels = modelCatalog?.models ?? []
    const sourceModels = value.mode === 'provider'
      ? (selectedProvider?.models.length ? selectedProvider.models : catalogModels)
      : catalogModels
    const seen = new Set<string>()
    for (const m of sourceModels) {
      if (seen.has(m.id)) continue
      seen.add(m.id)
      items.push({ value: m.id, label: m.label || m.id, ...(m.label && m.label !== m.id ? { description: m.id } : {}) })
    }
    const pickedModel = value.model
    if (pickedModel && !seen.has(pickedModel)) {
      items.push({ value: pickedModel, label: pickedModel })
    }
    return items
  }, [modelCatalog, selectedProvider, value])

  const handleRouteChange = (picked: string) => {
    if (picked === INHERIT) { onChange(null); return }
    if (picked === AUTO) { onChange({ mode: 'auto' }); return }
    if (picked.startsWith('provider:')) {
      const providerId = picked.slice('provider:'.length)
      const provider = modelProviders.find((item) => item.id === providerId)
      const defaultModel = provider?.smallModel || provider?.models[0]?.id || ''
      if (!defaultModel) {
        showError(t('ProjectWiki.providerNoModels'))
        return
      }
      onChange({ mode: 'provider', providerId, model: defaultModel })
      return
    }
    if (picked.startsWith('agent:')) {
      const agentId = picked.slice('agent:'.length)
      const match = AGENT_KINDS.find((each) => each === agentId)
      if (match) onChange({ mode: 'agent', agent: match })
    }
  }

  const handleModelChange = (pickedModel: string) => {
    if (!value || value.mode === 'auto') return
    if (value.mode === 'provider') {
      if (!pickedModel) return
      onChange({ mode: 'provider', providerId: value.providerId, model: pickedModel })
      return
    }
    onChange({ mode: 'agent', agent: value.agent, ...(pickedModel ? { model: pickedModel } : {}) })
  }

  return (
    <div className="wiki-model-picker">
      <ChatPicker
        label={t('ProjectWiki.summaryModel')}
        placement="below"
        value={routeValue}
        placeholder={t('ProjectWiki.modelAuto')}
        options={routeOptions}
        onChange={handleRouteChange}
      />
      {value && value.mode !== 'auto' && modelOptions.length > 0 && (
        <ChatPicker
          label={t('ProjectWiki.specificModel')}
          placement="below"
          value={value.model ?? ''}
          placeholder={t('ProjectWiki.agentDefaultModel')}
          options={modelOptions}
          onChange={handleModelChange}
        />
      )}
    </div>
  )
}
