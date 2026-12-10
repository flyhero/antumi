import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderModel } from '@antumi/protocol'
import type { AgentLaunch, AgentStage } from '../agent-adapter'
import type { ProviderLaunch } from '../../provider-launch'

vi.mock('./hermes-cli', () => ({
  detectHermes: vi.fn(),
  hermesCatalog: vi.fn(),
  requireHermes: async () => '/fake/hermes'
}))
// The mark a start on the new key reads before it attaches to a home: what the adapter asks of it is
// recorded here, as the home's own files are not what this file is about.
const stale = vi.hoisted(() => ({ marked: [] as string[], cleared: [] as string[] }))
// The gateway of a private home, answered without one to stop: what it would have done is what is read.
const gateway = vi.hoisted(() => ({ outcome: 'stopped' as StopOutcome, homes: [] as string[] }))
beforeEach(() => {
  gateway.outcome = 'stopped'
  gateway.homes.length = 0
  stale.marked.length = 0
  stale.cleared.length = 0
})
vi.mock('./hermes-gateway', () => ({
  stopPrivateGateway: async (home: string) => {
    gateway.homes.push(home)
    return gateway.outcome
  }
}))
vi.mock('./hermes-home', () => ({
  prepareHermesHome: async () => ({ home: '/sessions/c1/hermes-home' }),
  markGatewayStale: async (home: string) => { stale.marked.push(home) },
  clearGatewayStale: async (home: string) => { stale.cleared.push(home) }
}))

import { hermes } from './hermes-adapter'
import type { StopOutcome } from './hermes-gateway'

const models: ProviderModel[] = [{ id: 'deepseek-v4.1-flash', label: null, contextWindow: null, maxOutput: null, efforts: [] }]
const provider: ProviderLaunch = {
  providerId: 'opencode-go', endpoint: { wire: 'openai-chat', baseUrl: 'https://opencode.ai/zen/go/v1', anthropic: null },
  models, defaultModel: 'deepseek-v4.1-flash', smallModel: 'deepseek-v4.1-flash', headers: {}, apiKey: 'sk-go'
}
const stage: AgentStage = { sessionsRoot: '/sessions', conversationId: 'c1', stageId: 's1', planOnly: false }
const launch = (onProvider: boolean): AgentLaunch => ({
  providerSessionId: null,
  resume: false,
  handoffPath: null,
  cwd: '/work',
  extraProjects: [],
  ...(onProvider ? { provider } : {})
})

describe('a Hermes conversation on an Antumi provider', () => {
  it('keeps the shared launcher out of the private home’s lazy installs', async () => {
    const prepared = await hermes.launch?.prepare(stage, undefined, launch(true))
    expect(prepared?.env).toMatchObject({ HERMES_HOME: '/sessions/c1/hermes-home', HERMES_DISABLE_LAZY_INSTALLS: '1' })
  })

  it('starts on the user’s own Hermes unchanged when no provider is chosen', async () => {
    const prepared = await hermes.launch?.prepare(stage, undefined, launch(false))
    expect(prepared?.env).toBeUndefined()
  })
})

describe('stopping a conversation’s gateway', () => {
  it('stops the gateway of the home it ran in, and no other', async () => {
    expect(await hermes.launch?.cleanup?.(stage, 'delete')).toBe(true)
    expect(gateway.homes).toEqual(['/sessions/c1/hermes-home'])
    // A gateway that is down cannot still serve on the key, so nothing is left waiting for it.
    expect(stale.cleared).toContain('/sessions/c1/hermes-home')
  })

  it('keeps the home when its gateway will not come down', async () => {
    gateway.outcome = 'kept'
    expect(await hermes.launch?.cleanup?.(stage, 'delete')).toBe(false)
    expect(gateway.homes).toEqual(['/sessions/c1/hermes-home'])
  })

  it('drops a home whose gateway is gone before it is removed', async () => {
    gateway.outcome = 'absent'
    expect(await hermes.launch?.cleanup?.(stage, 'delete')).toBe(true)
  })

  it('says the gateway came down when it did', async () => {
    gateway.outcome = 'stopped'
    expect(await hermes.launch?.cleanup?.(stage, 'credentials')).toBe(true)
    expect(gateway.homes).toEqual(['/sessions/c1/hermes-home'])
    expect(stale.marked).toEqual([])
    expect(stale.cleared).toContain('/sessions/c1/hermes-home')
  })

  it('reports the gateway still running when a changed key could not stop it', async () => {
    // Whatever the reason, a gateway that will not come down still serves on the key it started on, so the home
    // has not gone and nothing may be read as having taken the key away.
    gateway.outcome = 'kept'
    expect(await hermes.launch?.cleanup?.(stage, 'credentials')).toBe(false)
    expect(gateway.homes).toEqual(['/sessions/c1/hermes-home'])
    // The home that stays behind says so, and the next start on the new key waits for it.
    expect(stale.marked).toEqual(['/sessions/c1/hermes-home'])
    expect(stale.cleared).toEqual([])
  })

  it('leaves no mark behind a deleted conversation, kept or not', async () => {
    // The conversation is going, so no later start has to be warned off its old key.
    gateway.outcome = 'kept'
    expect(await hermes.launch?.cleanup?.(stage, 'delete')).toBe(false)
    expect(stale.cleared).toContain('/sessions/c1/hermes-home')
    expect(stale.marked).toEqual([])
  })

  it('reports a home no gateway ever ran in as gone', async () => {
    gateway.outcome = 'absent'
    expect(await hermes.launch?.cleanup?.(stage, 'credentials')).toBe(true)
  })
})
