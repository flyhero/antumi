import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderModel } from '@antumi/protocol'
import { codexProviderCatalog, prepareCodexProviderCatalog } from './codex-model-catalog'

const model = (id: string, more: Partial<ProviderModel> = {}): ProviderModel => ({ id, label: null, contextWindow: null, maxOutput: null, efforts: [], ...more })

// The shape `codex debug models --bundled` prints, with a template closer to code-mode-only so the
// selector is exercised, and an unknown future field that must survive.
const bundled = {
  models: [
    {
      slug: 'fast-coder',
      visibility: 'list',
      tool_mode: 'code_mode_only',
      use_responses_lite: true,
      multi_agent_version: 'v2',
      model_messages: { instructions_template: 'CODE MODE PROMPT' },
      future_required_field: 'kept'
    },
    {
      slug: 'plain-coder',
      visibility: 'list',
      tool_mode: null,
      use_responses_lite: false,
      multi_agent_version: null,
      model_messages: { instructions_template: 'PLAIN PROMPT' },
      future_required_field: 'kept'
    }
  ]
}

let root: string | null = null
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('Codex provider model catalog', () => {
  it('builds entries from the bundled shape with the provider windows, efforts and labels', () => {
    const catalog = codexProviderCatalog({ models: [
      model('deepseek-v4.1-flash', { label: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000, efforts: ['low', 'high', 'max'] }),
      model('no-window', { contextWindow: null }),
      model('plain', { contextWindow: 128_000 })
    ] }, bundled)
    expect(catalog).not.toBeNull()
    const parsed = JSON.parse(catalog ?? '{}')
    expect(parsed.models).toHaveLength(2)
    expect(parsed.models[0]).toMatchObject({
      slug: 'deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash', context_window: 1_000_000, max_context_window: 1_000_000,
      default_reasoning_level: 'low', supported_reasoning_levels: [
        { effort: 'low', description: 'low' }, { effort: 'high', description: 'high' }, { effort: 'max', description: 'max' }
      ],
      effective_context_window_percent: 95, model_messages: { instructions_template: 'PLAIN PROMPT' },
      visibility: 'list', tool_mode: null, use_responses_lite: false, future_required_field: 'kept',
      service_tiers: [], additional_speed_tiers: [], upgrade: null, priority: 0
    })
    expect(parsed.models[1]).toMatchObject({
      slug: 'plain', display_name: 'plain', context_window: 128_000, max_context_window: 128_000,
      default_reasoning_level: null, supported_reasoning_levels: [], priority: 1
    })
  })

  it('leaves models without a context window to Codex and skips an unusable bundled shape', () => {
    expect(codexProviderCatalog({ models: [model('plain', { contextWindow: null })] }, bundled)).toBeNull()
    expect(codexProviderCatalog({ models: [model('m', { contextWindow: 1_000_000 })] }, { models: [{ slug: 'x' }] })).toBeNull()
  })

  it('writes the catalog privately in the stage folder and names it in the launch', async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-codex-catalog-'))
    const stage = { sessionsRoot: root, conversationId: 'conversation', stageId: 'stage' }
    const seen: string[][] = []
    const prepared = await prepareCodexProviderCatalog(stage, { models: [model('m', { contextWindow: 1_000_000 })] }, {
      command: '/fake/codex',
      run: async (command, args) => { seen.push([command, ...args]); return JSON.stringify(bundled) }
    })
    expect(seen).toEqual([['/fake/codex', 'debug', 'models', '--bundled']])
    const file = path.join(root, 'conversation', 'launch', 'stage', 'codex-models.json')
    expect(prepared.args).toEqual(['-c', `model_catalog_json=${JSON.stringify(file)}`])
    expect(JSON.parse(readFileSync(file, 'utf8')).models[0]).toMatchObject({ slug: 'm', context_window: 1_000_000 })
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('carries on without a catalog when the CLI cannot dump its models', async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-codex-catalog-'))
    const stage = { sessionsRoot: root, conversationId: 'conversation', stageId: 'stage' }
    const provider = { models: [model('m', { contextWindow: 1_000_000 })] }
    expect(await prepareCodexProviderCatalog(stage, provider, { run: async () => { throw new Error('unknown command') } })).toEqual({})
    expect(await prepareCodexProviderCatalog(stage, provider, { run: async () => 'not json' })).toEqual({})
    expect(await prepareCodexProviderCatalog(stage, { models: [model('plain')] }, { run: async () => JSON.stringify(bundled) })).toEqual({})
  })
})
