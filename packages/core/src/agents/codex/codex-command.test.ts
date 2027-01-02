import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentLaunch } from '../agent-adapter'
import { codex } from './codex-adapter'
import { codexCommand, withUntrustedProject } from './codex-command'

const host = vi.hoisted(() => ({ threadEnv: undefined as Record<string, string> | undefined }))
vi.mock('./codex-threads', () => ({ codexThreadEnv: () => host.threadEnv }))

const THREAD_ENV = { TOKIO_WORKER_THREADS: '2', RAYON_NUM_THREADS: '2' }
const launch: AgentLaunch = { providerSessionId: null, resume: false, handoffPath: null, extraProjects: [] }

afterEach(() => { host.threadEnv = undefined })

describe('Codex thread limits', () => {
  it('caps app-server workers on a constrained host and keeps account env beside them', () => {
    host.threadEnv = THREAD_ENV
    expect(codexCommand(launch).env).toEqual(THREAD_ENV)
    expect(codexCommand({ ...launch, account: { id: 'work', env: { CODEX_HOME: '/accounts/work' } } }).env).toEqual({
      ...THREAD_ENV,
      CODEX_HOME: '/accounts/work'
    })
  })

  it('leaves the Codex environment as before on other hosts', () => {
    expect(codexCommand(launch).env).toBeUndefined()
    expect(codexCommand({ ...launch, account: { id: 'work', env: { CODEX_HOME: '/accounts/work' } } }).env).toEqual({ CODEX_HOME: '/accounts/work' })
  })

  it('caps quick and warmup runs only on a constrained host', async () => {
    expect((await codex.warmup?.probe())?.env).toBeUndefined()
    expect((await codex.quick?.command('hello', null, '/tmp/out'))?.env).toBeUndefined()
    host.threadEnv = THREAD_ENV
    expect((await codex.warmup?.probe())?.env).toEqual(THREAD_ENV)
    expect((await codex.quick?.command('hello', null, '/tmp/out'))?.env).toEqual(THREAD_ENV)
  })
})

describe('withUntrustedProject', () => {
  it('names the folder in a table, dots and quotes in its path kept, beside what was prepared', () => {
    expect(withUntrustedProject({ env: { CODEX_HOME: '/h' }, args: ['-c', 'a=1'] }, '/work/my.app "x"')).toEqual({
      env: { CODEX_HOME: '/h' },
      args: ['-c', 'a=1', '-c', 'projects={"/work/my.app \\"x\\""={trust_level="untrusted"}}']
    })
    expect(withUntrustedProject({}, null)).toEqual({})
  })
})

describe('Codex team leads', () => {
  const mcp = { command: 'node', args: ['mcp.mjs'] }

  it('waits for Antumi\'s own tool server before opening a team lead\'s thread', () => {
    const lead = codexCommand({ ...launch, mcp, nativeSubagents: 'off' }).args
    expect(lead).toEqual(expect.arrayContaining(['-c', 'mcp_servers.antumi.required=true']))
    // Other chats keep Codex's default, so a failed server does not keep them from starting.
    expect(codexCommand({ ...launch, mcp }).args).not.toContain('mcp_servers.antumi.required=true')
    // Without Antumi's server there is nothing to wait for; a locked-down launch has its own config.
    expect(codexCommand({ ...launch, nativeSubagents: 'off' }).args).not.toContain('mcp_servers.antumi.required=true')
    expect(codexCommand({ ...launch, mcp, nativeSubagents: 'off', lockdown: { tools: ['project_read'] } }).args.join(' ')).not.toContain('required=true')
  })
})

describe('Codex context settings', () => {
  const codexContext = { window: 872_000, compactLimit: 400_000 }
  const account = { id: 'work', env: { CODEX_HOME: '/accounts/work' } }

  it('leaves both to the user\'s config.toml unless set', () => {
    expect(codexCommand(launch).args).toEqual(['app-server'])
    expect(codexCommand({ ...launch, codexContext: {} }).args).toEqual(['app-server'])
    expect(codexCommand({ ...launch, codexContext: { compactLimit: 200_000 } }).args).toEqual(['app-server', '-c', 'model_auto_compact_token_limit=200000'])
  })

  it('passes them on the user\'s own sign-in and on an account, which shares its config', () => {
    const args = ['app-server', '-c', 'model_context_window=872000', '-c', 'model_auto_compact_token_limit=400000']
    expect(codexCommand({ ...launch, codexContext }).args).toEqual(args)
    expect(codexCommand({ ...launch, codexContext, account }).args).toEqual(args)
  })

  it('leaves them out of a locked-down launch', () => {
    expect(codexCommand({ ...launch, codexContext, lockdown: { tools: [] } }).args.join(' ')).not.toMatch(/model_context_window|model_auto_compact/)
  })
})
