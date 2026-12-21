import { describe, expect, it } from 'vitest'
import { MODEL_PROVIDER_PRESETS } from './model-provider-presets'
import { CORE_FEATURES, rpcSchemas } from './rpc'
import { AnthropicEndpoint, EXTERNAL_QUOTA_ARG_MAX, EXTERNAL_QUOTA_ARGS_MAX, EXTERNAL_QUOTA_COMMAND_MAX, ExternalQuotaProgram, ExternalQuotaReader, GeminiEndpoint, MODEL_PROVIDER_PRESET_IDS, ModelProvider, ModelProviderInput, OpenAiEndpoint, ProviderModel, ProviderUrl, providerEndpoint, providerRouteKey, providerUrlProblem, providerWireFor } from './model-provider'
import { EXTERNAL_QUOTA_RESETS_AT_MAX, EXTERNAL_QUOTA_RESETS_AT_MIN, ExternalQuotaOutput } from './usage'

const provider = (changes: Partial<ModelProvider> = {}): ModelProvider => ({
  id: 'p1', name: 'P', preset: 'custom',
  anthropic: { baseUrl: 'https://a.example.com/anthropic', auth: 'auth_token', env: {} },
  openai: { chatUrl: 'https://a.example.com/v1', responsesUrl: null },
  models: [{ id: 'm', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'm', smallModel: 'm', agents: ['claude', 'codex', 'opencode', 'cursor'],
  hasKey: true, revision: 1, createdAt: 0, updatedAt: 0, ...changes
})

describe('model provider presets', () => {
  it.each(MODEL_PROVIDER_PRESET_IDS)('%s is a provider every agent it names can reach', (id) => {
    const preset = MODEL_PROVIDER_PRESETS[id]
    if (preset.anthropic) expect(AnthropicEndpoint.safeParse(preset.anthropic).success).toBe(true)
    if (preset.openai) expect(OpenAiEndpoint.safeParse(preset.openai).success).toBe(true)
    for (const model of preset.models) expect(ProviderModel.safeParse(model).success).toBe(true)
    const ids = preset.models.map((model) => model.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain(preset.defaultModel)
    expect(ids).toContain(preset.smallModel)
    for (const agent of preset.agents) expect(providerWireFor(preset, agent), agent).not.toBeNull()
    for (const url of [preset.keyUrl, preset.consoleUrl, preset.docsUrl]) expect(new URL(url).protocol).toBe('https:')
  })

  it('names Cursor in none, which runs only on its own account', () => {
    for (const preset of Object.values(MODEL_PROVIDER_PRESETS)) expect(preset.agents).not.toContain('cursor')
  })

  it('lists GLM-5.4 on both GLM Coding Plan presets', () => {
    for (const id of ['zhipu-glm-coding', 'zai-glm-coding'] as const) {
      const preset = MODEL_PROVIDER_PRESETS[id]
      expect(preset.models.find((model) => model.id === 'glm-5.4')).toMatchObject({ contextWindow: 1_000_000, reasoningSummaries: true })
      expect(preset.defaultModel).toBe('glm-5.3')
      expect(preset.smallModel).toBe('glm-5.3-flash')
    }
  })

  it('reads a provider of a preset it does not know as a custom one, keeping its endpoints', () => {
    const read = ModelProvider.parse({ ...provider(), preset: 'some-later-plan' })
    expect(read).toMatchObject({ preset: 'custom', anthropic: provider().anthropic, openai: provider().openai })
    expect(ModelProvider.parse(provider({ preset: 'deepseek' })).preset).toBe('deepseek')
  })

  it('drops a plan reading it cannot parse rather than the provider', () => {
    const planUsage = { status: 'ok', plan: 'Plus', error: null, updatedAt: 1, windows: [{ kind: 'session', model: null, usedPercent: 40, windowMinutes: 300, resetsAt: null }] }
    expect(ModelProvider.parse({ ...provider(), planUsage }).planUsage).toEqual(planUsage)
    const later = { ...planUsage, windows: [{ ...planUsage.windows[0], kind: 'hourly' }] }
    const read = ModelProvider.parse({ ...provider(), planUsage: later })
    expect(read.planUsage).toBeUndefined()
    expect(read.id).toBe('p1')
  })
})

describe('providerUrlProblem', () => {
  it.each([
    'https://ark.cn-beijing.volces.com/api/plan',
    'http://127.0.0.1:3425/v1', 'http://localhost:8080', 'http://[::1]:8317',
    'http://192.168.29.21:8317', 'http://10.0.0.2:8317/v1', 'http://172.16.0.2:8317/v1',
    'http://[fd00::1]:8317/v1', 'http://gateway.internal:8317/v1', 'http://example.com/v1'
  ])('accepts HTTP and HTTPS endpoints: %s', (url) => {
    expect(providerUrlProblem(url)).toBeNull()
    expect(ProviderUrl.safeParse(url).success).toBe(true)
  })

  it.each(['ftp://example.com', 'file:///tmp/provider', 'javascript:alert(1)', 'not a url'])('refuses invalid protocols and addresses: %s', (url) => {
    expect(providerUrlProblem(url)).toBe('invalid')
    expect(ProviderUrl.safeParse(url).success).toBe(false)
  })

  it.each(['http', 'https'])('refuses secrets in %s addresses', (scheme) => {
    expect(providerUrlProblem(`${scheme}://user:pass@example.com/v1`)).toBe('credentials')
    expect(providerUrlProblem(`${scheme}://example.com/v1?key=abc`)).toBe('query')
    expect(providerUrlProblem(`${scheme}://example.com/v1#frag`)).toBe('query')
  })
})

describe('providerEndpoint', () => {
  it('gives each agent the first wire it prefers that the provider serves', () => {
    const both = provider({ openai: { chatUrl: 'https://a.example.com/chat', responsesUrl: 'https://a.example.com/responses' } })
    expect(providerEndpoint(both, 'claude')).toMatchObject({ wire: 'anthropic', baseUrl: 'https://a.example.com/anthropic' })
    expect(providerEndpoint(both, 'codex')).toMatchObject({ wire: 'openai-responses', baseUrl: 'https://a.example.com/responses' })
    expect(providerEndpoint(both, 'opencode')).toMatchObject({ wire: 'openai-chat' })
    expect(providerEndpoint(provider({ openai: { chatUrl: null, responsesUrl: 'https://a.example.com/v1' } }), 'opencode')).toMatchObject({ wire: 'openai-responses' })
  })

  it('serves no agent the provider leaves out, none that lacks the wire, and never Cursor', () => {
    expect(providerEndpoint(provider({ agents: ['claude'] }), 'opencode')).toBeNull()
    expect(providerEndpoint(provider(), 'codex')).toBeNull()
    expect(providerEndpoint(provider({ anthropic: null }), 'claude')).toBeNull()
    expect(providerWireFor(provider(), 'cursor')).toBeNull()
  })

  it('keys a route by provider, wire and address alone', () => {
    const endpoint = providerEndpoint(provider(), 'claude')
    if (!endpoint) throw new Error('expected an endpoint')
    expect(providerRouteKey('p1', endpoint)).toBe('p1|anthropic|https://a.example.com/anthropic')
  })
})

it('routes a Gemini endpoint to Antigravity without enabling other agent wires', () => {
  const gemini = { baseUrl: 'https://generativelanguage.googleapis.com', auth: 'auth_token' as const, proxy: 'direct' as const }
  const configured = provider({ anthropic: null, openai: null, gemini, agents: ['antigravity'] })
  expect(providerEndpoint(configured, 'antigravity')).toEqual({ wire: 'gemini', baseUrl: gemini.baseUrl, anthropic: null, gemini })
  expect(providerEndpoint(configured, 'claude')).toBeNull()
  expect(ModelProvider.parse(provider()).gemini).toBeUndefined()
  expect(GeminiEndpoint.parse({ baseUrl: gemini.baseUrl })).toEqual({ baseUrl: gemini.baseUrl })
  expect(GeminiEndpoint.parse(gemini)).toEqual(gemini)
})

it.each(['file:///tmp/provider', 'https://user:pass@example.com', 'https://example.com?key=secret', 'https://example.com#fragment'])('applies the same address rules to Gemini: %s', (baseUrl) => {
  expect(GeminiEndpoint.safeParse({ baseUrl }).success).toBe(false)
})

it('declares new-api-quota-refresh feature and validates modelProviders.refreshQuota schema', () => {
  expect(CORE_FEATURES).toContain('new-api-quota-refresh')
  expect(rpcSchemas['modelProviders.refreshQuota'].params.parse({ id: 'custom-1' })).toEqual({ id: 'custom-1' })
  expect(rpcSchemas['modelProviders.refreshQuota'].params.safeParse({ id: '../bad' }).success).toBe(false)
  const parsed = rpcSchemas['modelProviders.refreshQuota'].result.parse({
    ...provider({ newApiThreshold: 1000, newApiQuota: { status: 'ok', key: 5000, balance: 10000 } })
  })
  expect(parsed.newApiQuota).toEqual({ status: 'ok', key: 5000, balance: 10000 })
})

describe('external quota reader contract', () => {
  const session = { kind: 'session', model: null, usedPercent: 12.5, windowMinutes: 300, resetsAt: 1_800_000_000_000 }
  const weekly = { kind: 'weekly', model: 'model-a', usedPercent: 0, windowMinutes: 10_080, resetsAt: null }

  it('validates windows, reset times in Unix milliseconds and a wallet', () => {
    expect(ExternalQuotaOutput.parse({
      plan: ' Pro ', windows: [session, weekly],
      wallet: { balance: '$12.34', hasCredits: true, unlimited: false, toppedUp: '$10.00', granted: '$2.34' }
    })).toEqual({
      plan: 'Pro', windows: [session, weekly],
      wallet: { balance: '$12.34', hasCredits: true, unlimited: false, toppedUp: '$10.00', granted: '$2.34' }
    })
    expect(ExternalQuotaOutput.parse({ windows: [{ ...session, resetsAt: EXTERNAL_QUOTA_RESETS_AT_MIN }] }).windows[0]?.resetsAt).toBe(EXTERNAL_QUOTA_RESETS_AT_MIN)
    expect(EXTERNAL_QUOTA_RESETS_AT_MIN).toBe(946_684_800_000)
    expect(EXTERNAL_QUOTA_RESETS_AT_MAX).toBe(253_402_300_799_999)
    expect(ExternalQuotaOutput.parse({ windows: [{ ...session, resetsAt: EXTERNAL_QUOTA_RESETS_AT_MAX }] }).windows[0]?.resetsAt).toBe(EXTERNAL_QUOTA_RESETS_AT_MAX)
    expect(ExternalQuotaOutput.parse({ windows: [{ kind: 'daily', usedPercent: 100, windowMinutes: 1440 }] }).windows)
      .toEqual([{ kind: 'daily', model: null, usedPercent: 100, windowMinutes: 1440, resetsAt: null }])
    expect(ExternalQuotaOutput.parse({ wallet: { balance: null, hasCredits: false, unlimited: true } }))
      .toEqual({ windows: [], wallet: { balance: null, hasCredits: false, unlimited: true } })
  })

  it('requires a window or wallet and refuses duplicates', () => {
    for (const raw of [{}, { windows: [] }, { windows: [], wallet: null }, { plan: 'Pro' }]) {
      expect(ExternalQuotaOutput.safeParse(raw).success, JSON.stringify(raw)).toBe(false)
    }
    expect(ExternalQuotaOutput.safeParse({ windows: [session, { ...session, usedPercent: 20 }] }).success).toBe(false)
    expect(ExternalQuotaOutput.safeParse({ windows: [session, { ...session, model: 'model-b' }] }).success).toBe(true)
  })

  it.each([
    ['percent below zero', { windows: [{ ...session, usedPercent: -1 }] }],
    ['percent above 100', { windows: [{ ...session, usedPercent: 100.1 }] }],
    ['non-finite percent', { windows: [{ ...session, usedPercent: Number.NaN }] }],
    ['zero-length window', { windows: [{ ...session, windowMinutes: 0 }] }],
    ['fractional window', { windows: [{ ...session, windowMinutes: 1.5 }] }],
    ['negative reset time', { windows: [{ ...session, resetsAt: -1 }] }],
    ['fractional reset time', { windows: [{ ...session, resetsAt: 1.5 }] }],
    ['a seconds timestamp as reset time', { windows: [{ ...session, resetsAt: 1_800_000_000 }] }],
    ['a reset time before 2000 in milliseconds', { windows: [{ ...session, resetsAt: EXTERNAL_QUOTA_RESETS_AT_MIN - 1 }] }],
    ['a reset time past year 9999', { windows: [{ ...session, resetsAt: EXTERNAL_QUOTA_RESETS_AT_MAX + 1 }] }],
    ['unknown window kind', { windows: [{ ...session, kind: 'hourly' }] }],
    ['empty model name', { windows: [{ ...session, model: ' ' }] }],
    ['oversized plan', { plan: 'p'.repeat(121), windows: [session] }],
    ['too many windows', { windows: Array.from({ length: 21 }, (_, index) => ({ ...session, model: `m-${index}` })) }],
    ['oversized balance', { wallet: { balance: '9'.repeat(201), hasCredits: true, unlimited: false } }],
    ['wallet missing flags', { wallet: { balance: '1' } }]
  ])('refuses %s', (_label, raw) => {
    expect(ExternalQuotaOutput.safeParse(raw).success).toBe(false)
  })

  it('defaults and limits a provider\'s reader setting', () => {
    expect(ExternalQuotaReader.parse({ command: ' /usr/bin/quota ' })).toEqual({ enabled: true, command: '/usr/bin/quota', args: [] })
    expect(ExternalQuotaProgram.parse({ command: 'q', args: ['--profile', 'a b'] })).toEqual({ command: 'q', args: ['--profile', 'a b'] })
    for (const raw of [
      { command: '' }, { command: '   ' }, { command: 'q\0x' }, { command: 'q'.repeat(EXTERNAL_QUOTA_COMMAND_MAX + 1) },
      { command: 'q', args: Array.from({ length: EXTERNAL_QUOTA_ARGS_MAX + 1 }, () => 'a') },
      { command: 'q', args: ['a'.repeat(EXTERNAL_QUOTA_ARG_MAX + 1)] }, { command: 'q', args: ['a\0b'] },
      { command: 'q', args: [''] }, { command: 'q', args: ['a\nb'] }, { command: 'q', args: ['a\rb'] }
    ]) {
      expect(ExternalQuotaReader.safeParse(raw).success, JSON.stringify(raw)).toBe(false)
    }
  })

  it('advertises the feature and gates local authorization methods', () => {
    expect(CORE_FEATURES).toContain('external-quota-reader')
    const params = rpcSchemas['modelProviders.authorizeQuotaReader'].params.parse({ id: 'custom-1', command: ' /usr/bin/q ', args: ['--a', 'b c'] })
    expect(params).toEqual({ id: 'custom-1', command: '/usr/bin/q', args: ['--a', 'b c'] })
    expect(rpcSchemas['modelProviders.authorizeQuotaReader'].params.safeParse({ id: '../bad', command: 'q' }).success).toBe(false)
    expect(rpcSchemas['modelProviders.revokeQuotaReader'].params.parse({ id: 'custom-1' })).toEqual({ id: 'custom-1' })
    expect(rpcSchemas['modelProviders.saveQuotaReader'].params.parse({ id: 'custom-1', quotaReader: { enabled: false, command: '/usr/bin/q', args: ['--a'] } }))
      .toEqual({ id: 'custom-1', quotaReader: { enabled: false, command: '/usr/bin/q', args: ['--a'] } })
    expect(rpcSchemas['modelProviders.saveQuotaReader'].params.parse({ id: 'custom-1', quotaReader: null })).toEqual({ id: 'custom-1', quotaReader: null })
    expect(rpcSchemas['modelProviders.saveQuotaReader'].params.safeParse({ id: 'custom-1', quotaReader: { command: 'q', args: [''] } }).success).toBe(false)
    const parsed = rpcSchemas['modelProviders.authorizeQuotaReader'].result.parse(provider({
      quotaReader: { enabled: true, command: '/usr/bin/q', args: ['--a'] }, quotaReaderAuthorized: true
    }))
    expect(parsed.quotaReader).toEqual({ enabled: true, command: '/usr/bin/q', args: ['--a'] })
    expect(parsed.quotaReaderAuthorized).toBe(true)
  })

  it('never lets a generic provider save carry local authorization', () => {
    const input = ModelProviderInput.parse({
      newApiThreshold: null, id: null, name: 'Relay', preset: 'custom',
      anthropic: { baseUrl: 'https://relay.example.com/anthropic', auth: 'auth_token', env: {} }, openai: null,
      models: [{ id: 'm', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
      defaultModel: 'm', smallModel: 'm', agents: ['claude'], apiKey: null,
      quotaReader: { enabled: true, command: '/usr/bin/q', args: ['--a'] },
      quotaReaderAuthorized: true, quotaReaderApproval: 'approved'
    })
    expect(input.quotaReader).toEqual({ enabled: true, command: '/usr/bin/q', args: ['--a'] })
    expect('quotaReaderAuthorized' in input).toBe(false)
    expect('quotaReaderApproval' in input).toBe(false)
  })
})
