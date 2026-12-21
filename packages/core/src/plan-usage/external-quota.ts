import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { ExternalQuotaOutput, type ModelProvider, type ProviderPlanUsage, type UsageWindow } from '@antumi/protocol'
import { cleanEnv, localDesktopLaunch } from '@antumi/protocol/node'
import { UsageFetchError } from '../usage-source'
import type { PlanUsageReader } from './plan-usage-reader'

export const EXTERNAL_QUOTA_TIMEOUT_MS = 10_000
export const EXTERNAL_QUOTA_OUTPUT_LIMIT = 256 * 1024
const KILL_WAIT_MS = 1_000

export type ExternalQuotaProcessResult =
  | { ok: true; stdout: string }
  | { ok: false; reason: 'spawn' | 'exit' | 'signal' | 'timeout' | 'output-limit' }

export type ExternalQuotaRunOptions = { timeoutMs?: number; outputLimit?: number }

const PROXY_ENV = /^(?:HTTP|HTTPS|ALL)_PROXY$/i

// Whether a proxy setting carries credentials in its authority, including a URL new URL() refuses.
function proxyHasCredentials(value: string): boolean {
  const trimmed = value.trim()
  const explicit = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  try {
    const url = new URL(explicit ? trimmed : `http://${trimmed}`)
    if (url.username !== '' || url.password !== '') return true
  } catch {
    // Fall back to checking the authority for userinfo.
  }
  const authority = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0] ?? ''
  return authority.includes('@')
}

// The minimal environment for an external quota program, without proxy variables that might carry
// credentials: the program can read its own local proxy credentials instead. General proxy and CA
// variables stay as cleanEnv provides them.
function externalQuotaEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const kept = cleanEnv(env)
  for (const key of Object.keys(kept)) {
    if (PROXY_ENV.test(key) && proxyHasCredentials(kept[key] ?? '')) delete kept[key]
  }
  return kept
}

// Runs the program directly with its argv: no shell, bounded time and output, and only the minimal
// environment a program needs to run (PATH, home, locale, temp, proxy and CA without proxy
// credentials), never the provider key or anything else core holds. Failures carry no program output.
export function runExternalQuotaProgram(command: string, args: readonly string[], options: ExternalQuotaRunOptions = {}): Promise<ExternalQuotaProcessResult> {
  const timeoutMs = options.timeoutMs ?? EXTERNAL_QUOTA_TIMEOUT_MS
  const outputLimit = options.outputLimit ?? EXTERNAL_QUOTA_OUTPUT_LIMIT
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(command, [...args], {
        shell: false,
        cwd: homedir(),
        env: externalQuotaEnv(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32'
      })
    } catch {
      resolve({ ok: false, reason: 'spawn' })
      return
    }
    let settled = false
    let failure: 'timeout' | 'output-limit' | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const chunks: Buffer[] = []
    let size = 0
    let errorSize = 0
    const finish = (result: ExternalQuotaProcessResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      for (const stream of [child.stdout, child.stderr]) {
        try { stream?.destroy() } catch {}
      }
      resolve(result)
    }
    const kill = () => {
      // The POSIX group also reaches descendants that would keep the output pipes open.
      if (process.platform !== 'win32' && child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL') } catch {}
      }
      try { child.kill('SIGKILL') } catch {}
    }
    const fail = (reason: 'timeout' | 'output-limit') => {
      if (settled || failure) return
      failure = reason
      kill()
      killTimer = setTimeout(() => finish({ ok: false, reason }), KILL_WAIT_MS)
      killTimer.unref()
    }
    timer = setTimeout(() => fail('timeout'), Math.max(1, timeoutMs))
    timer.unref()
    child.stdout?.on('data', (chunk: Buffer) => {
      if (failure) return
      size += chunk.byteLength
      if (size + errorSize > outputLimit) {
        fail('output-limit')
        return
      }
      chunks.push(chunk)
    })
    child.stdout?.on('error', () => {})
    // stderr is never kept or echoed, but it counts against the same output ceiling.
    child.stderr?.on('data', (chunk: Buffer) => {
      if (failure) return
      errorSize += chunk.byteLength
      if (size + errorSize > outputLimit) fail('output-limit')
    })
    child.stderr?.on('error', () => {})
    child.once('error', () => finish({ ok: false, reason: failure ?? 'spawn' }))
    child.once('close', (code, signal) => {
      if (failure) {
        finish({ ok: false, reason: failure })
      } else if (code === 0) {
        finish({ ok: true, stdout: Buffer.concat(chunks).toString('utf8') })
      } else {
        finish({ ok: false, reason: signal ? 'signal' : 'exit' })
      }
    })
  })
}

const FAILURE_TEXT: Record<'spawn' | 'exit' | 'signal' | 'timeout' | 'output-limit', string> = {
  spawn: '外部额度读取程序无法启动',
  exit: '外部额度读取程序退出失败',
  signal: '外部额度读取程序被终止',
  timeout: '外部额度读取程序超时',
  'output-limit': '外部额度读取程序输出超过上限'
}

export function parseExternalQuotaOutput(raw: unknown): Pick<ProviderPlanUsage, 'windows' | 'plan' | 'wallet'> {
  const parsed = ExternalQuotaOutput.safeParse(raw)
  if (!parsed.success) throw new UsageFetchError('request-failed', '外部额度读取程序的输出不是约定的 JSON')
  const output = parsed.data
  const windows: UsageWindow[] = output.windows.map((window) => ({
    kind: window.kind,
    model: window.model,
    usedPercent: window.usedPercent,
    windowMinutes: window.windowMinutes,
    resetsAt: window.resetsAt,
    labelFromMinutes: true
  }))
  const plan = output.plan?.trim() || null
  const wallet = output.wallet === null || output.wallet === undefined
    ? null
    : {
        balance: output.wallet.balance,
        hasCredits: output.wallet.hasCredits,
        unlimited: output.wallet.unlimited,
        ...(output.wallet.toppedUp === undefined ? {} : { toppedUp: output.wallet.toppedUp }),
        ...(output.wallet.granted === undefined ? {} : { granted: output.wallet.granted })
      }
  return { windows, plan, ...(wallet ? { wallet } : {}) }
}

export const readExternalQuota: PlanUsageReader = async (provider) => {
  const reader = provider.quotaReader
  if (!localDesktopLaunch() || provider.preset !== 'custom' || !reader || !reader.enabled || provider.quotaReaderAuthorized !== true) {
    throw new UsageFetchError('request-failed', '外部额度读取程序未启用或未授权')
  }
  const result = await runExternalQuotaProgram(reader.command, reader.args)
  if (!result.ok) throw new UsageFetchError('request-failed', FAILURE_TEXT[result.reason])
  let raw: unknown
  try {
    raw = JSON.parse(result.stdout)
  } catch {
    throw new UsageFetchError('request-failed', '外部额度读取程序没有输出有效的 JSON')
  }
  return parseExternalQuotaOutput(raw)
}

// The reader for a custom provider that has an enabled, authorized external program on this
// computer's own desktop backend; no model key is needed.
export function externalPlanUsageReader(provider: ModelProvider): PlanUsageReader | null {
  return localDesktopLaunch() && provider.preset === 'custom' && provider.quotaReader?.enabled === true && provider.quotaReaderAuthorized === true
    ? readExternalQuota
    : null
}
