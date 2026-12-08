import { describe, expect, it, vi } from 'vitest'
import type { ProviderModel } from '@antumi/protocol'
import type { AgentLaunch, AgentStage } from '../agent-adapter'
import type { ProviderLaunch } from '../../provider-launch'

vi.mock('./hermes-cli', () => ({
  detectHermes: vi.fn(),
  hermesCatalog: vi.fn(),
  requireHermes: async () => '/fake/hermes'
}))
vi.mock('./hermes-home', () => ({ prepareHermesHome: async () => ({ home: '/sessions/c1/hermes-home' }) }))

import { hermes } from './hermes-adapter'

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
