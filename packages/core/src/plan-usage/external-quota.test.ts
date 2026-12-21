import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelProvider } from '@antumi/protocol'
import { cleanEnv, LOCAL_DESKTOP_ENV, LOCAL_DESKTOP_MARKER } from '@antumi/protocol/node'
import { UsageFetchError } from '../usage-source'
import {
  EXTERNAL_QUOTA_OUTPUT_LIMIT, EXTERNAL_QUOTA_TIMEOUT_MS, externalPlanUsageReader, parseExternalQuotaOutput,
  readExternalQuota, runExternalQuotaProgram
} from './external-quota'

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-external-quota-'))
  tempDirs.push(dir)
  return dir
}
function script(source: string): string {
  const file = path.join(tempDir(), 'quota-reader.mjs')
  writeFileSync(file, source)
  return file
}
function provider(changes: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'custom-1', name: 'Relay', preset: 'custom',
    anthropic: { baseUrl: 'https://relay.example.com/anthropic', auth: 'auth_token', env: {} }, openai: null,
    models: [{ id: 'm', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
    defaultModel: 'm', smallModel: 'm', agents: ['claude'], hasKey: false, revision: 1, createdAt: 0, updatedAt: 0,
    quotaReader: { enabled: true, command: process.execPath, args: [] }, quotaReaderAuthorized: true,
    ...changes
  }
}

beforeEach(() => { vi.stubEnv(LOCAL_DESKTOP_ENV, LOCAL_DESKTOP_MARKER) })
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('external quota output', () => {
  it('maps the agreed JSON onto a provider plan reading', () => {
    expect(parseExternalQuotaOutput({
      plan: ' Pro ',
      windows: [
        { kind: 'session', usedPercent: 25.5, windowMinutes: 300, resetsAt: 1_800_000_000_000 },
        { kind: 'weekly', model: 'model-a', usedPercent: 40, windowMinutes: 10_080 }
      ],
      wallet: { balance: '$12.34', hasCredits: true, unlimited: false, toppedUp: '$10.00', granted: '$2.34' }
    })).toEqual({
      plan: 'Pro',
      windows: [
        { kind: 'session', model: null, usedPercent: 25.5, windowMinutes: 300, resetsAt: 1_800_000_000_000, labelFromMinutes: true },
        { kind: 'weekly', model: 'model-a', usedPercent: 40, windowMinutes: 10_080, resetsAt: null, labelFromMinutes: true }
      ],
      wallet: { balance: '$12.34', hasCredits: true, unlimited: false, toppedUp: '$10.00', granted: '$2.34' }
    })
    expect(parseExternalQuotaOutput({ wallet: { balance: null, hasCredits: false, unlimited: true } }))
      .toEqual({ plan: null, windows: [], wallet: { balance: null, hasCredits: false, unlimited: true } })
  })

  it('refuses anything outside the contract without echoing it', () => {
    for (const raw of [
      [], {}, { windows: [] }, { windows: [{ kind: 'session', usedPercent: 101, windowMinutes: 300 }] },
      { windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300, resetsAt: 1_800_000_000 }] }
    ]) {
      try {
        parseExternalQuotaOutput(raw)
        throw new Error('expected a refusal')
      } catch (error) {
        expect(error).toBeInstanceOf(UsageFetchError)
        expect(error).toMatchObject({ code: 'request-failed', message: '外部额度读取程序的输出不是约定的 JSON' })
      }
    }
  })
})

describe('running an external quota program', () => {
  it('passes arguments as argv without a shell and bounds the defaults', async () => {
    expect(EXTERNAL_QUOTA_TIMEOUT_MS).toBe(10_000)
    expect(EXTERNAL_QUOTA_OUTPUT_LIMIT).toBe(256 * 1024)
    const marker = path.join(tempDir(), 'shell-ran')
    const tricky = `hello world; touch "${marker}"; echo $(touch "${marker}") & echo pwned > "${marker}"`
    const file = script('process.stdout.write(JSON.stringify({ args: process.argv.slice(2) }))')
    const result = await runExternalQuotaProgram(process.execPath, [file, '--profile', tricky])
    expect(result).toEqual({ ok: true, stdout: expect.any(String) })
    if (!result.ok) throw new Error('expected a reading')
    expect(JSON.parse(result.stdout)).toEqual({ args: ['--profile', tricky] })
    expect(existsSync(marker)).toBe(false)
  })

  it('gives the program only a minimal environment without core secrets or credentialed proxies', async () => {
    vi.stubEnv('ANTUMI_TEST_PROVIDER_KEY', 'sk-secret-never-pass')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'token-secret-never-pass')
    vi.stubEnv('HTTP_PROXY', 'http://user:proxy-secret-never-pass@127.0.0.1:7890')
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:7891')
    vi.stubEnv('ALL_PROXY', 'socks5://127.0.0.1:1080')
    vi.stubEnv('NO_PROXY', '127.0.0.1,localhost')
    vi.stubEnv('NODE_EXTRA_CA_CERTS', '/tmp/synthetic-ca.pem')
    const file = script('process.stdout.write(JSON.stringify(process.env))')
    const result = await runExternalQuotaProgram(process.execPath, [file])
    if (!result.ok) throw new Error('expected a reading')
    const env = JSON.parse(result.stdout) as Record<string, string>
    expect(env.ANTUMI_TEST_PROVIDER_KEY).toBeUndefined()
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(env.HTTP_PROXY).toBeUndefined()
    expect(JSON.stringify(env)).not.toContain('proxy-secret-never-pass')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7891')
    expect(env.ALL_PROXY).toBe('socks5://127.0.0.1:1080')
    expect(env.NO_PROXY).toBe('127.0.0.1,localhost')
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/tmp/synthetic-ca.pem')
    expect(Object.keys(env).some((key) => key.toUpperCase() === 'PATH')).toBe(true)
    // The shared cleanEnv used by other child processes is unchanged.
    expect(cleanEnv({ HTTP_PROXY: 'http://user:proxy-secret-never-pass@127.0.0.1:7890' }).HTTP_PROXY).toBe('http://user:proxy-secret-never-pass@127.0.0.1:7890')
  })

  it('refuses to run or resolve an authorized external reader outside a local desktop launch', async () => {
    const marker = path.join(tempDir(), 'ran')
    const file = script(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); process.stdout.write(JSON.stringify({ windows: [{ kind: 'session', usedPercent: 1, windowMinutes: 300 }] }))`)
    const configured = provider({ quotaReader: { enabled: true, command: process.execPath, args: [file] } })
    for (const env of [
      { [LOCAL_DESKTOP_ENV]: '' },
      { [LOCAL_DESKTOP_ENV]: LOCAL_DESKTOP_MARKER, WSL_DISTRO_NAME: 'Ubuntu' },
      { [LOCAL_DESKTOP_ENV]: LOCAL_DESKTOP_MARKER, SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 2' }
    ]) {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
      expect(externalPlanUsageReader(configured)).toBeNull()
      await expect(readExternalQuota(configured, '')).rejects.toMatchObject({ code: 'request-failed', message: '外部额度读取程序未启用或未授权' })
      vi.stubEnv(LOCAL_DESKTOP_ENV, LOCAL_DESKTOP_MARKER)
      vi.stubEnv('WSL_DISTRO_NAME', '')
      vi.stubEnv('SSH_CONNECTION', '')
    }
    expect(existsSync(marker)).toBe(false)
  })

  it('stops a program that exceeds its time limit', async () => {
    const file = script('setInterval(() => {}, 1000)')
    const started = Date.now()
    expect(await runExternalQuotaProgram(process.execPath, [file], { timeoutMs: 150 })).toEqual({ ok: false, reason: 'timeout' })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('stops output beyond the ceiling on stdout or stderr and never returns stderr', async () => {
    const out = script('process.stdout.write("x".repeat(4096))')
    expect(await runExternalQuotaProgram(process.execPath, [out], { outputLimit: 1024 })).toEqual({ ok: false, reason: 'output-limit' })
    const err = script('process.stderr.write("secret-stderr ".repeat(200))')
    expect(await runExternalQuotaProgram(process.execPath, [err], { outputLimit: 512 })).toEqual({ ok: false, reason: 'output-limit' })
    const noisy = script('process.stderr.write("warning-not-echoed\\n"); process.stdout.write("{}")')
    const result = await runExternalQuotaProgram(process.execPath, [noisy])
    expect(result).toEqual({ ok: true, stdout: '{}' })
  })

  it('reports a nonzero exit, a signal, and a program that cannot start', async () => {
    expect(await runExternalQuotaProgram(process.execPath, [script('process.exit(3)')])).toEqual({ ok: false, reason: 'exit' })
    if (process.platform !== 'win32') {
      expect(await runExternalQuotaProgram(process.execPath, [script('process.kill(process.pid, "SIGTERM")')])).toEqual({ ok: false, reason: 'signal' })
    }
    expect(await runExternalQuotaProgram(path.join(tempDir(), 'missing-reader'), [])).toEqual({ ok: false, reason: 'spawn' })
  })
})

describe('reading through the external reader', () => {
  it('requires an enabled, authorized custom provider and never passes the model key', async () => {
    const file = script(`
      const secret = 'sk-model-key-never-pass'
      if (process.argv.includes(secret) || JSON.stringify(process.env).includes(secret)) process.exit(9)
      process.stdout.write(JSON.stringify({
        plan: 'Synthetic',
        windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300, resetsAt: 1800000000000 }],
        wallet: { balance: '10.00 USD', hasCredits: true, unlimited: false }
      }))
    `)
    const configured = provider({ quotaReader: { enabled: true, command: process.execPath, args: [file] } })
    expect(externalPlanUsageReader(configured)).toBe(readExternalQuota)
    expect(await readExternalQuota(configured, 'sk-model-key-never-pass')).toEqual({
      plan: 'Synthetic',
      windows: [{ kind: 'session', model: null, usedPercent: 20, windowMinutes: 300, resetsAt: 1_800_000_000_000, labelFromMinutes: true }],
      wallet: { balance: '10.00 USD', hasCredits: true, unlimited: false }
    })
    for (const blocked of [
      provider({ quotaReader: { enabled: false, command: process.execPath, args: [file] } }),
      provider({ quotaReaderAuthorized: false }),
      provider({ preset: 'minimax-cn' })
    ]) {
      expect(externalPlanUsageReader(blocked)).toBeNull()
      await expect(readExternalQuota(blocked, 'key')).rejects.toMatchObject({ code: 'request-failed', message: '外部额度读取程序未启用或未授权' })
    }
  })

  it('turns invalid JSON or a failed program into a generic failure without its output', async () => {
    const noise = 'sk-secret-output-not-echoed'
    const badJson = script(`process.stdout.write(${JSON.stringify(noise)})`)
    const configured = provider({ quotaReader: { enabled: true, command: process.execPath, args: [badJson] } })
    await expect(readExternalQuota(configured, 'key')).rejects.toMatchObject({
      code: 'request-failed', message: '外部额度读取程序没有输出有效的 JSON'
    })
    const failed = script(`process.stderr.write(${JSON.stringify(noise)}); process.exit(1)`)
    const failing = provider({ quotaReader: { enabled: true, command: process.execPath, args: [failed] } })
    await expect(readExternalQuota(failing, 'key')).rejects.toMatchObject({
      code: 'request-failed', message: '外部额度读取程序退出失败'
    })
  })

  it('reads a synthetic CLI and an independent loopback HTTP converter as real processes', async () => {
    const cli = script('process.stdout.write(JSON.stringify({ plan: "CLI", windows: [{ kind: "monthly", usedPercent: 10, windowMinutes: 43200, resetsAt: null }] }))')
    const cliProvider = provider({ quotaReader: { enabled: true, command: process.execPath, args: [cli, '--profile', 'synthetic'] } })
    expect(await readExternalQuota(cliProvider, '')).toEqual({
      plan: 'CLI', windows: [{ kind: 'monthly', model: null, usedPercent: 10, windowMinutes: 43_200, resetsAt: null, labelFromMinutes: true }]
    })

    let requests = 0
    const resetAt = 1_800_000_000_000
    const server = createServer((req, res) => {
      requests += 1
      if (req.url !== '/synthetic-quota') {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        subscription: { tier: 'Loopback Plan', five_hour: { used_percent: 35, reset_at_ms: resetAt }, seven_day: { used_percent: 60 } },
        credits: { balance: '$7.50' }
      }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('expected a TCP address')
      const converter = script(`
        import { get } from 'node:http'
        const url = process.argv[2]
        get(url, (res) => {
          if (res.statusCode !== 200) process.exit(2)
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => { body += chunk })
          res.on('end', () => {
            const raw = JSON.parse(body)
            const window = (kind, minutes, fields) => ({
              kind, windowMinutes: minutes, usedPercent: fields.used_percent,
              resetsAt: fields.reset_at_ms ?? null
            })
            process.stdout.write(JSON.stringify({
              plan: raw.subscription.tier,
              windows: [
                window('session', 300, raw.subscription.five_hour),
                window('weekly', 10080, raw.subscription.seven_day)
              ],
              wallet: { balance: raw.credits.balance, hasCredits: true, unlimited: false }
            }))
          })
        }).on('error', () => process.exit(3))
      `)
      const converted = provider({
        quotaReader: { enabled: true, command: process.execPath, args: [converter, `http://127.0.0.1:${address.port}/synthetic-quota`] }
      })
      expect(await readExternalQuota(converted, '')).toEqual({
        plan: 'Loopback Plan',
        windows: [
          { kind: 'session', model: null, usedPercent: 35, windowMinutes: 300, resetsAt: resetAt, labelFromMinutes: true },
          { kind: 'weekly', model: null, usedPercent: 60, windowMinutes: 10_080, resetsAt: null, labelFromMinutes: true }
        ],
        wallet: { balance: '$7.50', hasCredits: true, unlimited: false }
      })
      expect(requests).toBe(1)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
