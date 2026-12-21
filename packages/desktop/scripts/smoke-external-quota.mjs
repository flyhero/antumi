// From the repository root: node packages/desktop/scripts/smoke-external-quota.mjs
// Renders the real desktop settings page and status bar in headless Chrome, connected to a real
// core process with an isolated temporary HOME/ANTUMI_HOME and synthetic quota JSON only.
// Set ANTUMI_CHROMIUM to choose a Chromium/Chrome executable.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const desktopRoot = fileURLToPath(new URL('..', import.meta.url))
const entry = '/scripts/external-quota-fixture.tsx'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function browserPath() {
  if (process.env.ANTUMI_CHROMIUM) return process.env.ANTUMI_CHROMIUM
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) throw new Error('No Chrome or Chromium found; set ANTUMI_CHROMIUM to its executable.')
  return found
}

async function waitFor(check, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last
  for (;;) {
    try {
      last = await check()
      if (last) return last
    } catch (error) {
      last = error
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${last instanceof Error ? last.message : JSON.stringify(last)}`)
    await sleep(100)
  }
}

function killTree(child, signal) {
  if (!child || child.exitCode !== null) return
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch {
    // Already gone.
  }
}

const home = mkdtempSync(path.join(os.tmpdir(), 'antumi-external-quota-smoke-'))
const statePath = path.join(home, 'state.json')
const logPath = path.join(home, 'runs.log')
const readerScript = path.join(home, 'synthetic-reader.mjs')
const coreLog = path.join(home, 'core.log')
let core
let server
let browser

try {
  const resetAt = Date.now() + 3_600_000
  const initial = {
    output: {
      plan: 'Synthetic Plan',
      windows: [
        { kind: 'session', usedPercent: 20, windowMinutes: 300, resetsAt: resetAt },
        { kind: 'weekly', usedPercent: 50, windowMinutes: 10_080, resetsAt: null }
      ],
      wallet: { balance: '12.50 USD', hasCredits: true, unlimited: false, toppedUp: '10.00 USD', granted: '2.50 USD' }
    }
  }
  writeFileSync(statePath, JSON.stringify(initial))
  // An existing provider imported without a model key: the desktop form must configure, authorize
  // and revoke its reader without asking for a key first.
  writeFileSync(path.join(home, 'model-providers.json'), JSON.stringify({
    version: 1,
    providers: [{
      id: 'custom-keyless', name: 'Keyless Imported', preset: 'custom',
      anthropic: { baseUrl: 'http://127.0.0.1:1/anthropic', auth: 'auth_token', env: {} },
      openai: null, gemini: null,
      models: [{ id: 'synthetic-model', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
      defaultModel: 'synthetic-model', smallModel: 'synthetic-model',
      agents: ['claude'], headers: {}, smallJobs: 'provider',
      keyRef: null, revision: 1, createdAt: 1, updatedAt: 1
    }]
  }))
  writeFileSync(readerScript, `
    import { appendFileSync, readFileSync } from 'node:fs'
    const [statePath, logPath] = process.argv.slice(-2)
    appendFileSync(logPath, JSON.stringify({
      args: process.argv.slice(2),
      antumiEnv: Object.keys(process.env).filter((key) => key.startsWith('ANTUMI_')),
      hasProviderSecret: JSON.stringify(process.env).includes('never-pass-this-secret') || Object.keys(process.env).some((key) => /^(ANTHROPIC|OPENAI|GEMINI|GOOGLE)_/.test(key))
    }) + '\\n')
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    if (state.stderr) process.stderr.write(state.stderr)
    if (state.exit) process.exit(state.exit)
    process.stdout.write(JSON.stringify(state.output))
  `)

  const logFd = openSync(coreLog, 'w')
  core = spawn(process.execPath, [path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'), 'src/main.ts'], {
    cwd: path.join(repoRoot, 'packages/core'),
    detached: process.platform !== 'win32',
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      // The same local desktop launch marker packages and `pnpm dev` set on a local core;
      // remote backends never get it.
      ANTUMI_DESKTOP_LOCAL: '1',
      ANTUMI_HOME: home,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local/share'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      ANTUMI_SMOKE_SECRET: 'never-pass-this-secret'
    }
  })
  const coreStartedAt = Date.now()
  const endpointFile = path.join(home, 'core.json')
  await waitFor(() => existsSync(endpointFile) || (core.exitCode !== null && (() => { throw new Error(`core exited early:\n${readFileSync(coreLog, 'utf8')}`) })()), 'core.json', 30_000)
  const endpoint = JSON.parse(readFileSync(endpointFile, 'utf8'))
  console.log(`core ready on 127.0.0.1:${endpoint.port} with HOME/ANTUMI_HOME=${home}`)

  server = await createServer({
    configFile: false,
    root: desktopRoot,
    esbuild: { jsx: 'automatic' },
    server: { host: '127.0.0.1', port: 0 },
    optimizeDeps: { entries: [entry.slice(1)] },
    plugins: [{
      name: 'external-quota-fixture',
      configureServer(vite) {
        vite.middlewares.use('/external-quota-fixture', (_request, response) => {
          response.setHeader('content-type', 'text/html; charset=utf-8')
          response.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>External quota smoke</title></head><body><div id="root"></div><script type="module" src="' + entry + '"></script></body></html>')
        })
      }
    }]
  })
  await server.listen()
  browser = await chromium.launch({ executablePath: browserPath(), headless: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (error) => { pageErrors.push(error.message); console.log(`pageerror: ${error.message}`) })
  page.on('console', (message) => { if (message.type() === 'error') console.log(`console: ${message.text()}`) })
  page.setDefaultTimeout(20_000)
  await page.goto(`${server.resolvedUrls.local[0]}external-quota-fixture?port=${endpoint.port}&token=${encodeURIComponent(endpoint.token)}`)
  await page.locator('[data-testid="connection"][data-state="connected"]').waitFor({ timeout: 30_000 }).catch(async (error) => {
    console.log(`page body:\n${(await page.locator('body').innerText().catch(() => '<unreadable>')).slice(0, 2000)}`)
    console.log(`core log:\n${readFileSync(coreLog, 'utf8').split('\n').slice(-30).join('\n')}`)
    throw error
  })
  const features = (await page.locator('[data-testid="features"]').getAttribute('data-features')) ?? ''
  assert.ok(features.split(',').includes('external-quota-reader'), 'real core advertises external-quota-reader')
  console.log('connected real desktop renderer components to real core; external-quota-reader present')

  const provider = (name) => page.evaluate((wanted) => {
    const raw = document.querySelector('[data-testid="providers"]')?.getAttribute('data-json') ?? '[]'
    return JSON.parse(raw).find((entry) => entry.name === wanted)
  }, name)
  const waitProvider = (name, predicate, label) => waitFor(async () => {
    const found = await provider(name)
    return found && predicate(found) ? found : null
  }, label)
  const runs = () => existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []

  // 1. Add a custom provider through the real settings form, with a local quota program configured
  // but not yet authorized.
  await page.getByRole('button', { name: '添加服务商', exact: true }).click()
  const form = page.locator('form.provider-settings-form')
  await form.waitFor()
  await form.getByRole('radio', { name: /自定义/ }).click()
  const quotaSection = form.locator('section.provider-form-section', { has: page.getByRole('heading', { name: '外部额度读取' }) })
  await form.getByLabel('名称', { exact: true }).fill('Synthetic Relay')
  await form.locator('input[aria-label="API Key"]').fill('sk-model-secret-key')
  await form.getByPlaceholder('https://api.example.com/anthropic').fill('http://127.0.0.1:1/anthropic')
  await form.getByLabel('模型 ID', { exact: true }).fill('synthetic-model')
  await form.getByRole('checkbox', { name: 'Claude Code' }).check()
  await quotaSection.getByRole('checkbox', { name: '读取外部额度' }).check()
  const args = [readerScript, '--profile', 'a b', statePath, logPath]
  await quotaSection.locator('input.mono').fill(process.execPath)
  await quotaSection.locator('textarea').fill(args.join('\n'))
  await form.getByText('保存后，在本机确认授权后才会运行这个程序。').waitFor()
  await page.waitForFunction(() => {
    const button = document.querySelector('form.provider-settings-form button[type="submit"]')
    return button instanceof HTMLButtonElement && !button.disabled
  })
  await form.getByRole('button', { name: '保存并测试' }).click()
  await form.waitFor({ state: 'detached' })
  const saved = await waitProvider('Synthetic Relay', (entry) => entry.quotaReader?.command === process.execPath, 'saved provider')
  assert.equal(saved.quotaReaderAuthorized, false)
  assert.equal(saved.planUsage, undefined)
  await sleep(400)
  assert.equal(runs().length, 0, 'saving never runs the quota program')
  console.log('saved provider without authorization; reader did not run')

  // 2. Opening the saved program shows it unauthorized, and authorizing runs it once.
  await page.getByRole('button', { name: '编辑 Synthetic Relay' }).click()
  await form.waitFor()
  await form.getByText('尚未授权，本机不会运行这个程序。').waitFor()
  await form.getByRole('button', { name: '授权并允许运行' }).click()
  await form.getByText('已在本机授权，会定时读取；可在底栏或「用量额度」手动刷新。').waitFor()
  const authorizedAt = Date.now()
  const first = await waitProvider('Synthetic Relay', (entry) => entry.planUsage?.status === 'ok', 'authorized reading')
  assert.equal(first.planUsage.windows[0].usedPercent, 20)
  assert.equal(first.planUsage.wallet.balance, '12.50 USD')
  assert.equal(first.planUsage.plan, 'Synthetic Plan')
  const firstRuns = runs()
  assert.equal(firstRuns.length, 1)
  assert.deepEqual(firstRuns[0].args, args.slice(1))
  assert.deepEqual(firstRuns[0].antumiEnv, [])
  assert.equal(firstRuns[0].hasProviderSecret, false)
  console.log('local authorization ran the synthetic reader once with argv only and a clean environment')
  const firstUpdatedAt = first.planUsage.updatedAt

  // 3. The bottom bar shows the provider reading beside the agents.
  const bar = page.locator('[data-testid="statusbar"]')
  const segment = bar.locator('button.usage-segment').filter({ has: page.locator('[role="img"][aria-label="Synthetic Relay"]') })
  await segment.waitFor()
  assert.equal(await segment.getAttribute('data-stale'), null)
  const barText = await segment.innerText()
  assert.match(barText, /5 小时 20%/)
  assert.match(barText, /7 天 50%/)
  assert.match(barText, /12\.50 USD/)
  await segment.click()
  const dialog = page.getByRole('dialog', { name: 'Synthetic Relay 用量额度' })
  await dialog.waitFor()
  const card = await dialog.innerText()
  assert.match(card, /Synthetic Plan/)
  assert.match(card, /12\.50 USD/)
  console.log('status bar segment and card show the external quota windows and wallet')

  // 4. Changing the saved program's arguments in the form asks for a fresh save and authorization;
  // reverting restores the authorized state.
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await form.getByRole('button', { name: '取消', exact: true }).click()
  await form.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '编辑 Synthetic Relay' }).click()
  await form.waitFor()
  const editQuota = form.locator('section.provider-form-section', { has: page.getByRole('heading', { name: '外部额度读取' }) })
  await editQuota.locator('textarea').fill([...args, '--changed'].join('\n'))
  await form.getByText('程序或参数已改动，保存后需要在本机重新授权才会运行。').waitFor()
  assert.equal(await form.getByRole('button', { name: '撤销授权' }).count(), 0)
  await editQuota.locator('textarea').fill(args.join('\n'))
  await form.getByText('已在本机授权，会定时读取；可在底栏或「用量额度」手动刷新。').waitFor()
  await form.getByRole('button', { name: '取消', exact: true }).click()
  await form.waitFor({ state: 'detached' })

  // 5. Manual refresh from the bottom bar card reads new numbers.
  const refreshed = {
    output: {
      ...initial.output,
      windows: [{ ...initial.output.windows[0], usedPercent: 55 }, initial.output.windows[1]],
      wallet: { ...initial.output.wallet, balance: '7.25 USD' }
    }
  }
  writeFileSync(statePath, JSON.stringify(refreshed))
  await sleep(Math.max(0, 31_500 - (Date.now() - coreStartedAt)))
  await segment.click()
  await dialog.waitFor()
  await dialog.getByRole('button', { name: '立即刷新' }).click()
  const manualRefreshAt = Date.now()
  const second = await waitProvider('Synthetic Relay', (entry) => entry.planUsage?.status === 'ok' && entry.planUsage.windows[0].usedPercent === 55, 'manual refresh reading')
  assert.equal(second.planUsage.wallet.balance, '7.25 USD')
  await waitFor(async () => (await dialog.innerText()).includes('55%') && (await dialog.innerText()).includes('7.25 USD'), 'updated card')
  const secondUpdatedAt = second.planUsage.updatedAt
  assert.ok(secondUpdatedAt > firstUpdatedAt)
  console.log('manual refresh through the status bar card updated the reading')

  // 6. A failed run keeps the last good numbers, marked stale with their real time, and echoes no stderr.
  const secretStderr = 'sk-secret-stderr-never-echoed'
  writeFileSync(statePath, JSON.stringify({ exit: 1, stderr: secretStderr }))
  await sleep(Math.max(0, 31_500 - (Date.now() - manualRefreshAt)))
  await dialog.getByRole('button', { name: '立即刷新' }).click()
  const failed = await waitProvider('Synthetic Relay', (entry) => entry.planUsage?.status === 'error', 'failed reading')
  assert.equal(failed.planUsage.error, 'request-failed')
  assert.equal(failed.planUsage.updatedAt, secondUpdatedAt)
  assert.equal(failed.planUsage.windows[0].usedPercent, 55)
  assert.equal(failed.planUsage.wallet.balance, '7.25 USD')
  assert.ok(!JSON.stringify(failed.planUsage).includes(secretStderr))
  await waitFor(async () => {
    const text = await dialog.innerText()
    return text.includes('读取失败，稍后自动重试') && text.includes('数据停留在') && text.includes('55%') && text.includes('7.25 USD') && !text.includes(secretStderr)
  }, 'stale card')
  assert.equal(await segment.getAttribute('data-stale'), 'true')
  const staleBar = await segment.innerText()
  assert.match(staleBar, /55%/)
  assert.match(staleBar, /7\.25 USD/)
  const staleSettings = await page.locator('[data-testid="usage-settings"]').innerText()
  assert.match(staleSettings, /刷新失败；已有读数可能已过时。/)
  assert.match(staleSettings, /55%/)
  console.log('failed refresh kept 55% and 7.25 USD, marked stale at the last successful time, with no stderr shown')

  // 7. Revoking from the settings form removes the reading and stops runs.
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  const runsBeforeRevoke = runs().length
  await page.getByRole('button', { name: '编辑 Synthetic Relay' }).click()
  await form.waitFor()
  await form.getByRole('button', { name: '撤销授权' }).click()
  await form.getByText('尚未授权，本机不会运行这个程序。').waitFor()
  const revoked = await waitProvider('Synthetic Relay', (entry) => entry.quotaReaderAuthorized === false && entry.planUsage === undefined, 'revoked provider')
  assert.equal(revoked.planUsage, undefined)
  await waitFor(async () => (await segment.count()) === 0, 'status bar segment removed')
  await sleep(300)
  assert.equal(runs().length, runsBeforeRevoke)
  console.log('revoking removed the status bar reading and did not run the reader again')
  await form.getByRole('button', { name: '取消', exact: true }).click()
  await form.waitFor({ state: 'detached' })

  // 8. An existing keyless provider configures, authorizes and revokes its reader from the normal
  // settings form without filling in a model key.
  writeFileSync(statePath, JSON.stringify(initial))
  const keylessArgs = [readerScript, '--profile', 'keyless-ui', statePath, logPath]
  const runsBeforeKeyless = runs().length
  await page.getByRole('button', { name: '编辑 Keyless Imported' }).click()
  await form.waitFor()
  const keylessQuota = form.locator('section.provider-form-section', { has: page.getByRole('heading', { name: '外部额度读取' }) })
  await keylessQuota.getByRole('checkbox', { name: '读取外部额度' }).check()
  await keylessQuota.locator('input.mono').fill(process.execPath)
  await keylessQuota.locator('textarea').fill(keylessArgs.join('\n'))
  await page.waitForFunction(() => {
    const button = document.querySelector('form.provider-settings-form button[type="submit"]')
    return button instanceof HTMLButtonElement && !button.disabled
  })
  await form.getByRole('button', { name: '保存并测试' }).click()
  await form.waitFor({ state: 'detached' })
  const keylessSaved = await waitProvider('Keyless Imported', (entry) => entry.quotaReader?.command === process.execPath, 'saved keyless reader')
  assert.equal(keylessSaved.hasKey, false)
  assert.equal(keylessSaved.quotaReaderAuthorized, false)
  assert.equal(keylessSaved.planUsage, undefined)
  await sleep(300)
  assert.equal(runs().length, runsBeforeKeyless, 'saving a keyless reader never runs it')
  await page.getByRole('button', { name: '编辑 Keyless Imported' }).click()
  await form.waitFor()
  await form.getByText('尚未授权，本机不会运行这个程序。').waitFor()
  await form.getByRole('button', { name: '授权并允许运行' }).click()
  await form.getByText('已在本机授权，会定时读取；可在底栏或「用量额度」手动刷新。').waitFor()
  const keylessReading = await waitProvider('Keyless Imported', (entry) => entry.planUsage?.status === 'ok', 'keyless reading')
  assert.equal(keylessReading.planUsage.wallet.balance, '12.50 USD')
  assert.equal(runs().length, runsBeforeKeyless + 1)
  await form.getByRole('button', { name: '撤销授权' }).click()
  await form.getByText('尚未授权，本机不会运行这个程序。').waitFor()
  const keylessRevoked = await waitProvider('Keyless Imported', (entry) => entry.quotaReaderAuthorized === false && entry.planUsage === undefined, 'revoked keyless provider')
  assert.equal(keylessRevoked.planUsage, undefined)
  await form.getByRole('button', { name: '取消', exact: true }).click()
  await form.waitFor({ state: 'detached' })
  console.log('keyless provider saved, authorized and revoked its reader from settings without a model key')

  assert.deepEqual(pageErrors, [])
  console.log(`OK: desktop settings -> local authorization -> status bar -> manual refresh -> failure stale value (${((Date.now() - coreStartedAt) / 1000).toFixed(1)}s)`)
} finally {
  await browser?.close().catch?.(() => {})
  await server?.close().catch?.(() => {})
  if (core) {
    killTree(core, 'SIGTERM')
    await waitFor(() => core.exitCode !== null, 'core exit', 3_000).catch(async () => {
      killTree(core, 'SIGKILL')
      await sleep(300)
    })
  }
  rmSync(home, { recursive: true, force: true })
}
