import { z } from 'zod'
import type { AgentLaunch } from '../agent-adapter'
import { runCodexCli } from './codex-cli'

// The ChatGPT app's unified-computer-use plugin gives every Codex the cua_repl MCP server, which
// drives both browsers and desktop apps. Codex reached for its browser before Antumi's, and that
// one's policy, kept in the app, refuses a Codex that Antumi runs. So the command line replaces it
// with a disabled entry (codexCommand), and the thread gets it back with desktop apps alone:
// without it Codex does not know it has Computer Use, as node_repl beside it never says so.
const SURFACES = 'CUA_REPL_ENABLED_SURFACES'
// What its tools say of themselves. The plugin's own words teach browsers first, whatever the
// surfaces, and ask for markers only the ChatGPT app reads, which would show in the chat.
const WORDS = 'NODE_REPL_TOOL_OVERRIDES'
const Words = z.looseObject({ tools: z.looseObject({ js: z.looseObject({ description: z.string() }) }) })
const DESCRIPTION = `Computer Use: control the desktop apps on the user's computer by reading their windows, clicking and typing. Prefer purpose-built skills, connectors, APIs or CLIs when available. Not for web pages: use Antumi's browser tools for those, unless the user asks for a browser of their own, which is an app like any other.

On the first call, or after a reset, run exactly one of these, optionally assigning its result to a variable. The result brings the documentation and, for an app, its state: read it before going on, and use only the APIs it describes.

\`\`\`javascript
await cua.getState(); // the apps there are
\`\`\`

\`\`\`javascript
let app = await cua.getApp("Example App"); // by name, bundle ID or path
\`\`\`

Add to a result with \`nodeRepl.write(value)\` and \`await nodeRepl.emitImage(image)\`.`

function desktopWords(printed: string | undefined): string | null {
  const words = Words.safeParse(parsed(printed ?? ''))
  if (!words.success) return null
  const { tools } = words.data
  return JSON.stringify({ ...words.data, server_instructions: 'Computer Use: control of desktop apps through the initialized cua API.', tools: { ...tools, js: { ...tools.js, description: DESCRIPTION } } })
}

function parsed(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}

const Printed = z.looseObject({
  enabled: z.literal(true),
  transport: z.looseObject({
    type: z.literal('stdio'),
    command: z.string().min(1),
    args: z.array(z.string()).catch([]),
    env: z.record(z.string(), z.string()),
    env_vars: z.array(z.string()).catch([])
  }),
  enabled_tools: z.array(z.string()).nullish().catch(null),
  startup_timeout_sec: z.number().nullish().catch(null)
})

// What `codex mcp get cua_repl --json` prints, as the thread's config; null where it offers no
// desktop apps, or prints what this does not know.
export function desktopAppsConfig(printed: string): Record<string, unknown> | null {
  const server = Printed.safeParse(parsed(printed))
  if (!server.success) return null
  const { transport, enabled_tools: tools, startup_timeout_sec: timeout } = server.data
  if (!transport.env[SURFACES]?.split(',').includes('computer')) return null
  const words = desktopWords(transport.env[WORDS])
  if (!words) return null
  return { 'mcp_servers.cua_repl': {
    command: transport.command,
    args: transport.args.filter((arg) => arg !== '--require-browser-access'),
    env: { ...transport.env, [SURFACES]: 'computer', [WORDS]: words },
    env_vars: transport.env_vars,
    ...(tools ? { enabled_tools: tools } : {}),
    ...(timeout ? { startup_timeout_sec: timeout } : {})
  } }
}

// Desktop apps stay out of a run that only reads, that nobody watches, or that someone on a chat
// platform asks for. Codex itself says what the plugin is (absent when the user turned it off);
// over the protocol, as the entry is too long for a Windows command line.
export async function prepareCodexComputerUse(command: string, launch: AgentLaunch, env: Record<string, string>, run: typeof runCodexCli = runCodexCli): Promise<Record<string, unknown> | null> {
  if (!launch.mcp || launch.lockdown || launch.readOnly || launch.planOnly || launch.skipProjectConfig || launch.computerUse === 'off') return null
  return desktopAppsConfig(await run(command, ['mcp', 'get', 'cua_repl', '--json'], env).catch(() => ''))
}
