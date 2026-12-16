import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ProviderModel } from '@antumi/protocol'
import { planLaunch } from '@antumi/protocol/node'
import { refreshActiveAgentProxy, buildActiveAgentChildEnv } from '../../agent-proxy'
import type { ProviderLaunch } from '../../provider-launch'
import { launchDir, launchRoot, privateDir, writePrivateFile, type CommandRunner, type StageRef } from '../../stage-launch'

// Codex reads what a model takes from its own model metadata. A provider model it does not know
// falls back to 272k (258.4k usable), however large its context window is; a catalog carrying the
// provider's windows is what makes Codex treat the model as known. The catalog replaces Codex's
// bundled one, so entries copy the bundled shape of the installed Codex (a future required field
// comes along) and the generic fallback's behaviour, with the provider's values.

type Recorded = Record<string, unknown>

const recordOf = (value: unknown): Recorded | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null

type Template = { entry: Recorded; instructions: string }

// A bundled model's prompt stands in for the generic one Codex uses for unknown models, whose text
// is not in the catalog dump. Prefer the closest to a plain coding model (no code-mode-only tools,
// no Responses-lite, visible), so a third-party model keeps the usual tools.
function instructionsTemplate(bundled: unknown): Template | null {
  const body = recordOf(bundled)
  const entries = Array.isArray(body?.models) ? body.models.map(recordOf) : []
  const candidates: Template[] = []
  for (const entry of entries) {
    if (!entry) continue
    const instructions = recordOf(entry.model_messages)?.instructions_template
    if (typeof instructions === 'string' && instructions.trim()) candidates.push({ entry, instructions })
  }
  const score = ({ entry }: Template) =>
    (entry.tool_mode === null || entry.tool_mode === undefined ? 4 : 0)
    + (entry.use_responses_lite === true ? 0 : 2)
    + (entry.visibility === 'list' ? 1 : 0)
    + (entry.multi_agent_version === null || entry.multi_agent_version === undefined ? 1 : 0)
  let best: Template | null = null
  for (const candidate of candidates) if (!best || score(candidate) > score(best)) best = candidate
  return best
}

function catalogEntry(template: Template, model: ProviderModel, priority: number): Recorded {
  const {
    available_in_plans: _plans, base_instructions: _base, minimal_client_version: _version,
    prefer_websockets: _websockets, supports_parallel_tool_calls: _parallel,
    supports_reasoning_summaries: _summaries, ...templateEntry
  } = template.entry
  const efforts = model.efforts.filter((effort) => effort.length > 0)
  const defaultReasoning = efforts.includes('medium') ? 'medium' : efforts[0] ?? null
  return {
    ...templateEntry,
    slug: model.id,
    display_name: model.label ?? model.id,
    description: null,
    default_reasoning_level: defaultReasoning,
    supported_reasoning_levels: efforts.map((effort) => ({ effort, description: effort })),
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority,
    additional_speed_tiers: [],
    service_tiers: [],
    default_service_tier: null,
    available_access_programs: null,
    availability_nux: null,
    upgrade: null,
    model_messages: { instructions_template: template.instructions },
    include_skills_usage_instructions: false,
    include_plugin_usage_instructions: false,
    include_apps_usage_instructions: false,
    supports_reasoning_summary_parameter: true,
    default_reasoning_summary: 'auto',
    support_verbosity: false,
    default_verbosity: null,
    apply_patch_tool_type: null,
    web_search_tool_type: 'text',
    truncation_policy: { mode: 'bytes', limit: 10_000 },
    supports_image_detail_original: false,
    context_window: model.contextWindow,
    max_context_window: model.contextWindow,
    auto_compact_token_limit: null,
    comp_hash: null,
    effective_context_window_percent: 95,
    experimental_supported_tools: [],
    // Codex does not need a provider's image flag: it kept sending images to any provider model.
    input_modalities: ['text', 'image'],
    supports_search_tool: false,
    supports_experimental_context: false,
    use_responses_lite: false,
    supports_reasoning_effort_updates: false,
    guardian: null,
    node_repl_auto_review_required: false,
    node_repl_disabled: false,
    requires_sandboxed_review: false,
    auto_review_model_override: null,
    model_specialty: null,
    tool_mode: null,
    multi_agent_version: null,
    multi_agent_reasoning_effort: null,
    multi_agent_tools_in_code_mode: null
  }
}

// A Codex catalog for a provider's models that name a context window, or null where none does or
// the bundled shape has no prompt to carry.
export function codexProviderCatalog(provider: Pick<ProviderLaunch, 'models'>, bundled: unknown): string | null {
  const template = instructionsTemplate(bundled)
  if (!template) return null
  const models = provider.models.filter((model) => model.contextWindow !== null)
  if (!models.length) return null
  return JSON.stringify({ models: models.map((model, index) => catalogEntry(template, model, index)) })
}

const execute = promisify(execFile)

const runCodex: CommandRunner = async (command, args) => {
  await refreshActiveAgentProxy()
  const launch = planLaunch(command, [...args], process.cwd(), buildActiveAgentChildEnv('codex'))
  const pending = execute(launch.file, launch.args, { env: launch.env, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
  pending.child.stdin?.end()
  return (await pending).stdout
}

type CatalogOptions = { command?: string; run?: CommandRunner }

// Writes the provider's catalog into the stage's private launch folder and returns the config
// override naming it. Where the installed Codex cannot dump its bundled shape, the launch carries
// on without a catalog, as before.
export async function prepareCodexProviderCatalog(stage: StageRef, provider: Pick<ProviderLaunch, 'models'>, { command = 'codex', run = runCodex }: CatalogOptions = {}): Promise<{ args?: string[] }> {
  if (!provider.models.some((model) => model.contextWindow !== null)) return {}
  let dumped: string
  try {
    dumped = await run(command, ['debug', 'models', '--bundled'])
  } catch {
    return {}
  }
  let bundled: unknown
  try {
    bundled = JSON.parse(dumped)
  } catch {
    return {}
  }
  const text = codexProviderCatalog(provider, bundled)
  if (!text) return {}
  await privateDir(launchRoot(stage.sessionsRoot, stage.conversationId))
  await privateDir(launchDir(stage))
  const file = path.join(launchDir(stage), 'codex-models.json')
  await writePrivateFile(file, text)
  return { args: ['-c', `model_catalog_json=${JSON.stringify(file)}`] }
}
