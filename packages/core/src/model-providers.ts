import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  NewApiThreshold, ExternalQuotaReader as ExternalQuotaReaderSchema, type NewApiQuota, AgentKind, AnthropicEndpoint, GeminiEndpoint, MODEL_PROVIDER_PRESETS, ModelProviderId, ModelProviderPreset, OpenAiEndpoint, ProviderHeaders, ProviderModel, ProviderSmallJobs, agentDescriptor, providerUrlProblem, providerWireFor, sameModels,
  type ExternalQuotaReader, type ModelProvider, type ModelProviderInput, type ModelProviderModels, type ModelProviderModelsQuery, type ModelProviderProbe, type ProviderPlanUsage
} from '@antumi/protocol'
import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'
import type { CredentialStore } from './credential-store'
import { fetchProviderModels } from './model-provider-models'
import { probeModelProvider } from './model-provider-probe'
import type { QuotaAlerts } from './quota-alerts'
import { readNewApiQuota } from './new-api-quota'
import type { PlanUsageTarget } from './plan-usage'
import { Rejection } from './rejection'
import type { Connection } from './rpc-server'

// A provider as the file keeps it. A preset's endpoints aren't kept: they come from the preset
// table at each use, so a release that fixes one fixes every provider made from it. Nor are its
// models while the user keeps the preset's list (null): a release that adds or retires one reaches
// those providers too, and their default and small model follow the preset's unless chosen. keyRef names
// the credential holding its key, a new one per key: an edit writes the new key, then the list
// naming it, then drops the old, so a failure midway never pairs one address with another's key.
const Saved = z.object({
  id: ModelProviderId,
  name: z.string(),
  preset: ModelProviderPreset,
  anthropic: AnthropicEndpoint.nullable(),
  openai: OpenAiEndpoint.nullable(),
  gemini: GeminiEndpoint.nullable().optional(),
  models: z.array(ProviderModel).nullable(),
  defaultModel: z.string().nullable(),
  smallModel: z.string().nullable(),
  agents: z.array(AgentKind),
  // Absent in files written before them: none, and small jobs on the provider.
  headers: ProviderHeaders.optional(),
  smallJobs: ProviderSmallJobs.optional(),
  // A reader value this release cannot read is dropped alone; it never makes the whole provider
  // file unreadable.
  quotaReader: ExternalQuotaReaderSchema.optional().catch(undefined),
  // Fingerprint of the enabled program, its arguments and the provider's own address/preset
  // authorized on this computer; never set by a save.
  quotaReaderApproval: z.string().optional(),
  newApiThreshold: NewApiThreshold.optional(),
  keyRef: z.string().nullable(),
  revision: z.number().int(),
  createdAt: z.number(),
  updatedAt: z.number()
})
type Saved = z.infer<typeof Saved>
const SavedFile = z.object({ version: z.literal(1), providers: z.array(Saved) })

// Keys sit under the credential store's `model-provider`, one record per keyRef.
const CREDENTIALS = 'model-provider'

export type ResolvedModelProvider = { provider: ModelProvider; apiKey: string }

export function modelProvidersFor(connection: Pick<Connection, 'mobile'>, providers: ModelProvider[]): ModelProvider[] {
  if (!connection.mobile) return providers
  // Phones keep their existing view: plan windows and errors for presets, DeepSeek's wallet stays
  // off, and a custom provider keeps only its old New API fields (an external quota reading is
  // desktop-only, whatever state it is in). A phone never receives or authorizes a local reader.
  return providers.map((provider) => {
    const { quotaReader: _reader, quotaReaderAuthorized: _authorized, planUsage, ...rest } = provider
    const showPlan = provider.preset !== 'custom' && !(provider.preset === 'deepseek' && planUsage !== undefined)
    if (provider.quotaReader === undefined && provider.quotaReaderAuthorized === undefined && showPlan === (planUsage !== undefined)) return provider
    return { ...rest, ...(showPlan && planUsage !== undefined ? { planUsage } : {}) }
  })
}

const URL_PROBLEM: Record<'invalid' | 'credentials' | 'query', string> = {
  invalid: '地址要用有效的 http:// 或 https:// URL',
  credentials: '地址里不能带用户名或密码',
  query: '地址里不能带 ? 参数或 # 片段'
}

// The user's model providers: settings in one file, keys in the credential store, so the file holds
// nothing secret. Changes run one at a time.
export class ModelProviderStore {
  private readonly quotas = new Map<string, NewApiQuota>()
  private readonly planUsage = new Map<string, ProviderPlanUsage>()
  private readonly querying = new Map<Saved, Promise<void>>()
  private quotaTimer?: NodeJS.Timeout
  private quotaAlerts?: QuotaAlerts
  private providers: Saved[] = []
  // The file is there but could not be read: neither it nor the keys it names are touched until it is fixed.
  private unreadable = false
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly file: string,
    private readonly credentials: CredentialStore,
    private readonly changed: (providers: ModelProvider[]) => void = () => {},
    private readonly newId: (preset: string) => string = (preset) => `${preset}-${randomBytes(3).toString('hex')}`,
    private readonly credentialsChanged: (id: string) => Promise<void> = async () => {}
  ) {}

  async load(): Promise<void> {
    this.unreadable = true
    try {
      const raw = await readJsonIfExists(this.file)
      if (raw === undefined) {
        this.providers = []
      } else {
        const parsed = SavedFile.safeParse(raw)
        if (!parsed.success) {
          console.error(`[antumi-core] ${this.file} is not a list of model providers; leaving it and its keys alone until it is fixed`)
          this.providers = []
          return
        }
        this.providers = parsed.data.providers
      }
    } catch (error) {
      console.error(`[antumi-core] cannot read ${this.file}:`, error instanceof Error ? error.message : error)
      this.providers = []
      return
    }
    this.unreadable = false
    // Keys an edit wrote but never got to name, or failed to drop.
    const named = new Set(this.providers.map((provider) => provider.keyRef))
    for (const ref of this.credentials.instances(CREDENTIALS)) {
      if (!named.has(ref)) await this.credentials.delete(CREDENTIALS, ref).catch(() => {})
    }
  }

  startQuotaMonitoring(alerts: QuotaAlerts): void {
    this.quotaAlerts = alerts
    const refresh = () => { for (const saved of this.providers) void this.refreshMonitoredQuota(saved) }
    refresh()
    this.quotaTimer = setInterval(refresh, 5 * 60_000)
    this.quotaTimer.unref()
  }

  stopQuotaMonitoring(): void {
    clearInterval(this.quotaTimer)
    this.quotaAlerts = undefined
  }

  async refreshQuota(id: string): Promise<ModelProvider> {
    const saved = this.require(id)
    if (monitoredThreshold(saved) == null) return this.shown(saved)
    await this.queryQuota(saved)
    // Removed while on the wire: the caller still gets an answer, and the list already dropped it.
    return this.shown(this.providers.find((each) => each.id === id) ?? saved)
  }

  private refreshMonitoredQuota(saved: Saved): Promise<void> {
    if (!this.quotaAlerts) return Promise.resolve()
    return this.queryQuota(saved)
  }

  private queryQuota(saved: Saved): Promise<void> {
    if (monitoredThreshold(saved) == null) return Promise.resolve()
    const pending = this.querying.get(saved)
    if (pending) return pending
    // Clean up in a microtask so even a synchronous no-key path never leaks an entry.
    const task = this.runQuotaQuery(saved).finally(() => {
      if (this.querying.get(saved) === task) this.querying.delete(saved)
    })
    this.querying.set(saved, task)
    return task
  }

  private async runQuotaQuery(saved: Saved): Promise<void> {
    const alerts = this.quotaAlerts
    const provider = this.shown(saved)
    const key = this.keyOf(saved)
    const quota = key ? await readNewApiQuota(provider, key) : { status: 'no-key' } as const
    // An edit, removal or monitoring stop while the request was on the wire owns the next reading.
    if ((alerts && this.quotaAlerts !== alerts) || !this.providers.includes(saved)) return
    this.quotaAlerts?.provider(provider, quota, Date.now())
    if (JSON.stringify(this.quotas.get(saved.id)) !== JSON.stringify(quota)) {
      this.quotas.set(saved.id, quota)
      this.changed(this.list())
    }
  }

  // Each provider with its key, for reading its plan's quota; never sent to a client.
  planUsageTargets(): PlanUsageTarget[] {
    return this.providers.map((saved) => ({ provider: this.shown(saved), apiKey: this.keyOf(saved), identity: planIdentity(saved) }))
  }

  // A plan reading, kept only while the provider is still as it was read: undefined drops it.
  setPlanUsage(id: string, identity: string, usage: ProviderPlanUsage | undefined): void {
    const saved = this.providers.find((each) => each.id === id)
    if (!saved) return
    if (usage === undefined) {
      if (!this.planUsage.delete(id)) return
    } else {
      if (planIdentity(saved) !== identity || JSON.stringify(this.planUsage.get(id)) === JSON.stringify(usage)) return
      this.planUsage.set(id, usage)
    }
    this.changed(this.list())
  }

  list(): ModelProvider[] {
    return this.providers.map((saved) => this.shown(saved))
  }

  get(id: string): ModelProvider | null {
    const saved = this.providers.find((each) => each.id === id)
    return saved ? this.shown(saved) : null
  }

  // With its key, for whatever starts an agent on it or asks it something; never sent to a client.
  resolve(id: string): ResolvedModelProvider | null {
    const saved = this.providers.find((each) => each.id === id)
    const apiKey = saved ? this.keyOf(saved) : null
    return saved && apiKey ? { provider: this.shown(saved), apiKey } : null
  }

  async probe(id: string): Promise<ModelProviderProbe> {
    this.require(id)
    const resolved = this.resolve(id)
    if (!resolved) throw new Rejection('model-provider-key-missing', '这个服务商还没有填 API Key')
    return probeModelProvider(resolved.provider, resolved.apiKey)
  }

  // A key kept goes only where it was saved to go: a client could otherwise send it anywhere by
  // naming a new address and leaving the key out.
  async fetchModels(query: ModelProviderModelsQuery): Promise<ModelProviderModels> {
    const endpoints = endpointsOf(query)
    checkEndpoints(endpoints)
    const apiKey = query.apiKey ?? this.keptKey(query.id, endpoints)
    const saved = query.id === null ? null : this.require(query.id)
    return fetchProviderModels(endpoints, apiKey, { headers: query.headers ?? saved?.headers ?? {} })
  }

  // allowMissingKey: an import brings a provider without the key it had elsewhere, for the user to
  // fill in here; id: the target id an import creates it under; fromImport: an import never gains
  // or keeps local trust in an external quota reader.
  save(input: ModelProviderInput, options: { allowMissingKey?: boolean; id?: string; fromImport?: boolean } = {}): Promise<ModelProvider> {
    return this.serially(async () => {
      // Saving would write the file over with what was read of it, nothing: the providers in it, and their keys, gone.
      if (this.unreadable) throw new Rejection('model-providers-unreadable', `读不了服务商配置文件 ${this.file}，为了不覆盖里面的服务商，暂时不能保存。修好或删除这个文件后重启 Antumi 再试`)
      const previous = input.id === null ? null : this.require(input.id)
      const endpoints = endpointsOf(input)
      checkEndpoints(endpoints)
      if (input.apiKey === null && previous && !options.allowMissingKey) this.keptKey(previous.id, endpoints)
      const keyKept = input.apiKey === null && previous !== null && this.keyOf(previous) !== null && providerAddresses(this.shown(previous)) === providerAddresses(endpoints)
      const ids = input.models.map((model) => model.id)
      if (new Set(ids).size !== ids.length) throw new Rejection('model-provider-model-missing', '模型列表里有重复的名字')
      for (const model of [input.defaultModel, input.smallModel]) {
        if (!ids.includes(model)) throw new Rejection('model-provider-model-missing', `模型 ${model} 不在模型列表里`)
      }
      const agents = [...new Set(input.agents)]
      for (const agent of agents) {
        if (!providerWireFor(endpoints, agent)) throw new Rejection('model-provider-agent-unsupported', `${agentDescriptor(agent).label} 用不了这个服务商的接口`)
      }
      if (input.apiKey === null && !keyKept && !options.allowMissingKey) throw new Rejection('model-provider-key-missing', '还没有填 API Key')
      const now = Date.now()
      const id = previous?.id ?? (options.id ? ModelProviderId.parse(options.id) : this.newId(input.preset))
      const revision = (previous?.revision ?? 0) + 1
      const keyRef = input.apiKey === null ? (keyKept ? previous?.keyRef ?? null : null) : `${id}.${revision}`
      if (input.apiKey !== null && keyRef !== null) {
        await this.credentials.set(CREDENTIALS, keyRef, { kind: 'model-provider', payload: { apiKey: input.apiKey }, account: null, updatedAt: now })
      }
      // The preset's own list, kept as the preset's so it follows the table; the user's, as given.
      const preset = input.preset === 'custom' ? null : MODEL_PROVIDER_PRESETS[input.preset]
      const follows = preset !== null && sameModels(input.models, preset.models)
      const quotaReader = input.preset === 'custom'
        ? normalizeQuotaReader(input.quotaReader === undefined ? previous?.quotaReader : input.quotaReader)
        : null
      const readerKey = quotaReaderKey(quotaReader)
      const previousReader = previous ? normalizeQuotaReader(previous.quotaReader) : null
      const previousKey = quotaReaderKey(previousReader)
      const savedEndpoints: Pick<Saved, 'preset' | 'anthropic' | 'openai' | 'gemini'> = {
        preset: input.preset,
        anthropic: input.preset === 'custom' ? endpoints.anthropic : null,
        openai: input.preset === 'custom' ? endpoints.openai : null,
        gemini: input.preset === 'custom' ? endpoints.gemini ?? null : null
      }
      // Trust survives an edit that leaves the enabled program, its arguments and the provider's
      // own preset and addresses alone. An import that carries a reader never keeps or gains
      // trust; one that leaves the field out keeps the local reader (and an existing trust for
      // that same program and provider) as this computer had it.
      const readerFromImport = options.fromImport === true && input.quotaReader !== undefined
      const previousApprovalKey = previous && previousReader ? quotaReaderApprovalKey(previous, previousReader) : null
      const quotaReaderApproval = !readerFromImport && readerKey !== null && previousKey === readerKey
        && previous !== null && previousApprovalKey !== null && previous.quotaReaderApproval === previousApprovalKey
        && providerScope(previous) === providerScope(savedEndpoints)
        ? previous.quotaReaderApproval
        : undefined
      const saved: Saved = {
        id, name: input.name, preset: input.preset,
        anthropic: savedEndpoints.anthropic,
        openai: savedEndpoints.openai,
        gemini: savedEndpoints.gemini,
        models: follows ? null : input.models,
        defaultModel: follows && input.defaultModel === preset.defaultModel ? null : input.defaultModel,
        smallModel: follows && input.smallModel === preset.smallModel ? null : input.smallModel,
        agents,
        // An older client sends neither: what was saved stays.
        newApiThreshold: input.newApiThreshold === undefined ? previous?.newApiThreshold : input.newApiThreshold,
        headers: input.headers ?? previous?.headers ?? {},
        smallJobs: input.smallJobs ?? previous?.smallJobs ?? 'provider',
        ...(quotaReader ? { quotaReader } : {}),
        ...(quotaReaderApproval ? { quotaReaderApproval } : {}),
        keyRef, revision, createdAt: previous?.createdAt ?? now, updatedAt: now
      }
      await this.write(previous ? this.providers.map((each) => (each.id === id ? saved : each)) : [...this.providers, saved])
      if (previous?.keyRef && previous.keyRef !== keyRef) await this.credentials.delete(CREDENTIALS, previous.keyRef).catch(() => {})
      // An edit that left the key alone changes no key, so nothing has to be stopped.
      if (keyRef !== (previous?.keyRef ?? null)) await this.keyChanged(id)
      return this.shown(saved)
    })
  }

  // Changes only an existing custom provider's external quota reader. The address, models,
  // headers, key and revision stay exactly as they were.
  saveQuotaReader(id: string, reader: ExternalQuotaReader | null): Promise<ModelProvider> {
    return this.serially(async () => {
      const saved = this.require(id)
      if (saved.preset !== 'custom') throw new Rejection('model-provider-quota-reader-unsupported', '只有自定义服务商可以配置外部额度读取程序')
      const quotaReader = normalizeQuotaReader(reader)
      const readerKey = quotaReaderKey(quotaReader)
      const previousKey = quotaReaderKey(normalizeQuotaReader(saved.quotaReader))
      if (readerKey === previousKey) return this.shown(saved)
      const next: Saved = { ...saved }
      if (quotaReader) next.quotaReader = quotaReader
      else delete next.quotaReader
      delete next.quotaReaderApproval
      next.updatedAt = Date.now()
      await this.write(this.providers.map((each) => (each.id === id ? next : each)))
      return this.shown(next)
    })
  }

  // Trusts the exact external quota program saved for a custom provider to run on this computer.
  // Only an explicit local action calls this; saving and importing never do.
  authorizeQuotaReader(id: string, command: string, args: readonly string[]): Promise<ModelProvider> {
    return this.serially(async () => {
      const saved = this.require(id)
      const reader = saved.preset === 'custom' ? normalizeQuotaReader(saved.quotaReader) : null
      if (!reader) throw new Rejection('model-provider-quota-reader-missing', '这个服务商还没有配置外部额度读取程序')
      if (!reader.enabled) throw new Rejection('model-provider-quota-reader-disabled', '外部额度读取程序未启用')
      const key = quotaReaderApprovalKey(saved, reader)
      if (key === null || reader.command !== command || !sameArgs(reader.args, args)) {
        throw new Rejection('model-provider-quota-reader-changed', '读取程序已改动，请确认后重新授权')
      }
      if (saved.quotaReaderApproval === key) return this.shown(saved)
      const next: Saved = { ...saved, quotaReaderApproval: key, updatedAt: Date.now() }
      await this.write(this.providers.map((each) => (each.id === id ? next : each)))
      return this.shown(next)
    })
  }

  revokeQuotaReader(id: string): Promise<ModelProvider> {
    return this.serially(async () => {
      const saved = this.require(id)
      if (saved.quotaReaderApproval === undefined) return this.shown(saved)
      const next: Saved = { ...saved }
      delete next.quotaReaderApproval
      next.updatedAt = Date.now()
      await this.write(this.providers.map((each) => (each.id === id ? next : each)))
      return this.shown(next)
    })
  }

  remove(id: string): Promise<void> {
    return this.serially(async () => {
      const saved = this.require(id)
      await this.write(this.providers.filter((each) => each.id !== id))
      if (saved.keyRef) await this.credentials.delete(CREDENTIALS, saved.keyRef).catch(() => {})
      await this.keyChanged(id)
    })
  }

  // The key this provider ran on is another one now, or none: what the conversations started on the old
  // one has to go, so the next start opens on the key saved just now. A failure here is a log line, never a
  // save that reads as failed after its file is already written.
  private async keyChanged(id: string): Promise<void> {
    try {
      await this.credentialsChanged(id)
    } catch (error) {
      console.error(`[antumi-core] stopping what ran on ${id}'s old key failed:`, error instanceof Error ? error.message : error)
    }
  }

  private shown(saved: Saved): ModelProvider {
    const { keyRef: _keyRef, newApiThreshold: _newApiThreshold, quotaReader: savedReader, quotaReaderApproval, ...rest } = saved
    const preset = saved.preset === 'custom' ? null : MODEL_PROVIDER_PRESETS[saved.preset]
    const threshold = monitoredThreshold(saved)
    const quotaReader = saved.preset === 'custom' ? normalizeQuotaReader(savedReader) : null
    const authorized = quotaReader !== null && quotaReaderApproval === quotaReaderApprovalKey(saved, quotaReader)
    const models = saved.models ?? (preset ? [...preset.models] : [])
    const ids = models.map((model) => model.id)
    // A model chosen from the preset's list that a release retired gives way to the preset's own.
    const pick = (chosen: string | null, presets: string | undefined) => (chosen !== null && ids.includes(chosen) ? chosen : presets !== undefined && ids.includes(presets) ? presets : ids[0] ?? '')
    return {
      ...rest,
      ...(threshold !== undefined && { newApiThreshold: threshold }),
      ...(this.quotas.has(saved.id) && { newApiQuota: this.quotas.get(saved.id) }),
      ...(this.planUsage.has(saved.id) && { planUsage: this.planUsage.get(saved.id) }),
      ...(quotaReader && { quotaReader, quotaReaderAuthorized: authorized }),
      anthropic: preset ? preset.anthropic : saved.anthropic,
      openai: preset ? preset.openai : saved.openai,
      gemini: saved.gemini ?? null,
      models,
      defaultModel: pick(saved.defaultModel, preset?.defaultModel),
      smallModel: pick(saved.smallModel, preset?.smallModel),
      modelsFromPreset: saved.models === null,
      headers: saved.headers ?? {},
      smallJobs: saved.smallJobs ?? 'provider',
      hasKey: this.keyOf(saved) !== null
    }
  }

  // The saved provider's key, for endpoints at the addresses it has now.
  private keptKey(id: string | null, endpoints: Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'>): string {
    const saved = id === null ? null : this.require(id)
    const apiKey = saved ? this.keyOf(saved) : null
    if (!saved || !apiKey) throw new Rejection('model-provider-key-missing', '还没有填 API Key')
    if (providerAddresses(this.shown(saved)) !== providerAddresses(endpoints)) throw new Rejection('model-provider-key-missing', '换了接口地址，要重新填 API Key')
    return apiKey
  }

  private keyOf(saved: Saved): string | null {
    return saved.keyRef ? this.credentials.get(CREDENTIALS, saved.keyRef)?.payload.apiKey ?? null : null
  }

  private require(id: string): Saved {
    const saved = this.providers.find((each) => each.id === id)
    if (!saved) throw new Rejection('model-provider-unknown', '没有这个服务商')
    return saved
  }

  private serially<T>(action: () => Promise<T>): Promise<T> {
    const result = this.chain.catch(() => {}).then(action)
    this.chain = result
    return result
  }

  private async write(providers: Saved[]): Promise<void> {
    await writePrivateJson(this.file, { version: 1, providers })
    const before = this.providers
    this.providers = providers
    for (const old of before) {
      if (providers.some((saved) => saved.id === old.id)) continue
      this.quotas.delete(old.id)
      this.planUsage.delete(old.id)
      this.quotaAlerts?.resetProvider(old.id, false)
    }
    for (const saved of providers) {
      if (before.includes(saved)) continue
      const previous = before.find((item) => item.id === saved.id)
      // Another key or address reads another plan: the old numbers are not this one's.
      if (previous && planIdentity(previous) !== planIdentity(saved)) this.planUsage.delete(saved.id)
      const monitored = monitoredThreshold(saved) != null
      if (previous?.keyRef !== saved.keyRef || (previous ? monitoredThreshold(previous) != null : false) !== monitored) {
        this.quotas.delete(saved.id)
        this.quotaAlerts?.resetProvider(saved.id, monitored)
      }
      void this.refreshMonitoredQuota(saved)
    }
    this.changed(this.list())
  }
}

function endpointsOf(input: Pick<ModelProviderInput, 'preset' | 'anthropic' | 'openai' | 'gemini'>): Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'> {
  return input.preset === 'custom'
    ? { anthropic: input.anthropic ?? null, openai: input.openai ?? null, gemini: input.gemini ?? null }
    : { anthropic: MODEL_PROVIDER_PRESETS[input.preset].anthropic, openai: MODEL_PROVIDER_PRESETS[input.preset].openai, gemini: null }
}

// What a plan reading depends on: a reading taken under another is dropped. A preset's plan is read
// with its key and headers, so those count. A custom provider's external program is read without
// the model key: its instance, preset, endpoint addresses, program, enabled state and authorization
// count, while the key, headers and how the model API authenticates do not.
function planIdentity(saved: Saved): string {
  const quotaReader = saved.preset === 'custom' ? normalizeQuotaReader(saved.quotaReader) : null
  const authorized = quotaReader !== null && saved.quotaReaderApproval === quotaReaderApprovalKey(saved, quotaReader)
  if (saved.preset === 'custom') return JSON.stringify([saved.id, providerScope(saved), quotaReader, authorized])
  return JSON.stringify([providerScope(saved), saved.keyRef, saved.headers ?? {}, quotaReader, authorized])
}

type ProviderScopeFields = Pick<Saved, 'preset' | 'anthropic' | 'openai'> & { gemini?: Saved['gemini'] }
type ApprovalFields = ProviderScopeFields & Pick<Saved, 'id'>

// The provider a quota reader belongs to: its preset and every endpoint address, not how the model
// API authenticates or what headers it sends.
function providerScope(provider: ProviderScopeFields): string {
  return JSON.stringify([provider.preset, providerAddresses(provider)])
}

function normalizeQuotaReader(reader: ExternalQuotaReader | null | undefined): ExternalQuotaReader | null {
  if (!reader) return null
  const command = reader.command.trim()
  if (!command) return null
  return { enabled: reader.enabled ?? true, command, args: [...reader.args] }
}

function quotaReaderKey(reader: ExternalQuotaReader | null): string | null {
  return reader ? JSON.stringify([reader.enabled, reader.command, reader.args]) : null
}

function quotaReaderApprovalKey(provider: ApprovalFields, reader: ExternalQuotaReader | null): string | null {
  if (reader === null) return null
  return JSON.stringify([provider.id, providerScope(provider), reader.enabled, reader.command, reader.args])
}

function sameArgs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((arg, index) => arg === right[index])
}

// A preset is the vendor's own endpoint, never a New API site: a threshold saved on one (the
// switch was once offered there) is kept but neither polled nor shown, so it never reads as failed.
function monitoredThreshold(saved: Saved): number | null | undefined {
  return saved.preset === 'custom' ? saved.newApiThreshold : undefined
}

// Every endpoint address (Anthropic, OpenAI chat/responses and Gemini), shared with config transfer.
export function providerAddresses(endpoints: Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'>): string {
  return JSON.stringify([endpoints.anthropic?.baseUrl ?? null, endpoints.openai?.chatUrl ?? null, endpoints.openai?.responsesUrl ?? null, endpoints.gemini?.baseUrl ?? null])
}

function checkEndpoints(endpoints: Pick<ModelProvider, 'anthropic' | 'openai' | 'gemini'>): void {
  if (!endpoints.anthropic && !endpoints.openai && !endpoints.gemini) throw new Rejection('model-provider-endpoint-missing', '至少要填一个接口地址')
  const urls = [endpoints.anthropic?.baseUrl, endpoints.openai?.chatUrl, endpoints.openai?.responsesUrl, endpoints.gemini?.baseUrl].filter((url) => typeof url === 'string')
  for (const url of urls) {
    const problem = providerUrlProblem(url)
    if (problem) throw new Rejection('model-provider-insecure-url', URL_PROBLEM[problem])
  }
}
