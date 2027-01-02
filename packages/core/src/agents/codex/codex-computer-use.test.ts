import { describe, expect, it, vi } from 'vitest'
import type { AgentLaunch } from '../agent-adapter'
import { CodexAppServer } from './codex-app-server'
import { desktopAppsConfig, prepareCodexComputerUse } from './codex-computer-use'

const WORDS = JSON.stringify({ server_instructions: 'UI', tools: { js: { description: 'browsers first', field_descriptions: { code: 'c' } }, js_reset: { description: 'r' } } })

// As codex-cli 0.180.0 prints it, its env shortened.
const printed = (surfaces: string | undefined, enabled = true, words: string | null = WORDS) => JSON.stringify({
  name: 'cua_repl', enabled, disabled_reason: null,
  transport: {
    type: 'stdio', command: '/app/node_repl', args: ['--require-browser-access'],
    env: { ...(surfaces === undefined ? {} : { CUA_REPL_ENABLED_SURFACES: surfaces }), ...(words ? { NODE_REPL_TOOL_OVERRIDES: words } : {}), CODEX_HOME: '/h' }, env_vars: ['PIPE'], cwd: null
  },
  enabled_tools: ['js', 'js_reset'], disabled_tools: null, startup_timeout_sec: 120.0, tool_timeout_sec: null
})
const LAUNCH: AgentLaunch = { providerSessionId: null, resume: false, handoffPath: null, extraProjects: [], mcp: { command: 'node', args: [] } }
const CONFIG = { 'mcp_servers.cua_repl': {
  command: '/app/node_repl', args: [], env: { CUA_REPL_ENABLED_SURFACES: 'computer', NODE_REPL_TOOL_OVERRIDES: expect.stringContaining('Not for web pages'), CODEX_HOME: '/h' }, env_vars: ['PIPE'],
  enabled_tools: ['js', 'js_reset'], startup_timeout_sec: 120
} }

describe('Codex computer use', () => {
  it('keeps the desktop apps and leaves the browsers out', () => {
    const config = desktopAppsConfig(printed('browser,computer'))
    expect(config).toEqual(CONFIG)
    expect(JSON.stringify(config)).not.toContain('browsers first')
    // The rest of what the tools say stays.
    expect(JSON.stringify(config)).toContain('field_descriptions')
  })

  it('gives nothing where there are no desktop apps to keep', () => {
    for (const each of [printed('browser'), printed(undefined), printed('browser,computer', false), printed('browser,computer', true, null), printed('browser,computer', true, 'x'), '', 'not json', '{}']) expect(desktopAppsConfig(each)).toBeNull()
  })

  it('asks Codex in the home the chat starts in, and goes without when it cannot say', async () => {
    const run = vi.fn(async () => printed('browser,computer'))
    expect(await prepareCodexComputerUse('codex', LAUNCH, { CODEX_HOME: '/account' }, run)).toEqual(CONFIG)
    expect(run).toHaveBeenCalledWith('codex', ['mcp', 'get', 'cua_repl', '--json'], { CODEX_HOME: '/account' })
    expect(await prepareCodexComputerUse('codex', LAUNCH, {}, async () => { throw new Error('No MCP server named cua_repl') })).toBeNull()
  })

  it('stays out of runs that only read, that nobody watches, or that a chat platform asks for', async () => {
    const run = vi.fn(async () => printed('browser,computer'))
    const without: Partial<AgentLaunch>[] = [{ readOnly: { dirs: [] } }, { planOnly: { dirs: [] } }, { skipProjectConfig: true }, { computerUse: 'off' }, { lockdown: { tools: [] } }]
    for (const each of without) expect(await prepareCodexComputerUse('codex', { ...LAUNCH, ...each }, {}, run)).toBeNull()
    expect(run).not.toHaveBeenCalled()
  })

  it('asks for the app, which is what a yes covers', () => {
    const driver = new CodexAppServer('stage', { cwd: '/w', extraDirs: [], resume: null })
    driver.apply({ dir: 'in', at: 1, frame: { id: 0, method: 'mcpServer/elicitation/request', params: { serverName: 'cua_repl', message: 'Allow Computer Use to use "Calculator"?', _meta: {
      codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', persist: ['session', 'always'], tool_name: 'get_app_state',
      tool_params: { app: 'com.apple.calculator' }, tool_params_display: [{ name: 'app', display_name: 'App', value: 'Calculator' }]
    } } } })
    expect(driver.items.list().find((item) => item.kind === 'approval')).toMatchObject({
      title: 'Computer Use (Calculator)', choices: [{ id: 'allow' }, { id: 'allowForSession', grants: [{ values: ['Computer Use (Calculator)'] }] }, { id: 'deny' }]
    })
  })

  it('gives the config as the thread opens, new, resumed or forked', () => {
    for (const from of [{ resume: null }, { resume: 't' }, { resume: 't', fork: 'turn' }]) {
      const driver = new CodexAppServer('stage', { cwd: '/w', extraDirs: [], sessionConfig: CONFIG, ...from })
      const send = () => { const frames = driver.due(); for (const frame of frames) driver.apply({ dir: 'out', at: 1, frame }); return frames }
      const [init] = send() as { id: string }[]
      driver.apply({ dir: 'in', at: 1, frame: { id: init!.id, result: {} } })
      expect(send()).toContainEqual(expect.objectContaining({ id: 'antumi-thread', params: expect.objectContaining({ config: CONFIG }) }))
    }
  })
})
