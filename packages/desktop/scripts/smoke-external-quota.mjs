// From the repository root after `pnpm build`: node packages/desktop/scripts/smoke-external-quota.mjs
// Launches the real built desktop app in Electron (formal main + preload) against a real core on
// an isolated temporary HOME/ANTUMI_HOME and synthetic quota JSON only. No real app data is read.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const desktopRoot = fileURLToPath(new URL('..', import.meta.url))
const electronBinary = createRequire(import.meta.url)('electron')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, label, timeoutMs = 20_000) {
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
const userData = path.join(home, 'user-data')
const statePath = path.join(home, 'state.json')
const logPath = path.join(home, 'runs.log')
const readerScript = path.join(home, 'synthetic-reader.mjs')
const coreLog = path.join(home, 'core.log')
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL'].includes(key)
))
let core
let app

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
  const provider = (id, name, keyRef) => ({
    id, name, preset: 'custom',
    anthropic: { baseUrl: 'http://127.0.0.1:1/anthropic', auth: 'auth_token', env: {} },
    openai: null, gemini: null,
    models: [{ id: 'synthetic-model', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
    defaultModel: 'synthetic-model', smallModel: 'synthetic-model',
    agents: ['claude'], headers: {}, smallJobs: 'provider',
    keyRef, revision: 1, createdAt: 1, updatedAt: 1
  })
  // Both keyless shapes: keyRef null, and keyRef naming a credential that is not present.
  writeFileSync(path.join(home, 'model-providers.json'), JSON.stringify({
    version: 1,
    providers: [provider('custom-keyless', 'Keyless Imported', null), provider('custom-lost', 'Lost Key Imported', 'custom-lost.1')]
  }))
  writeFileSync(readerScript, `
    import { appendFileSync, readFileSync } from 'node:fs'
    const [statePath, logPath] = process.argv.slice(-2)
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    appendFileSync(logPath, JSON.stringify({
      args: process.argv.slice(2),
      antumiEnv: Object.keys(process.env).filter((key) => key.startsWith('ANTUMI_')),
      hasProviderSecret: JSON.stringify(process.env).includes('never-pass-this-secret') || Object.keys(process.env).some((key) => /^(ANTHROPIC|OPENAI|GEMINI|GOOGLE)_/.test(key))
    }) + '\\n')
    if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs))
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
      ...cleanEnv,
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
  console.log(`core ready on 127.0.0.1:${endpoint.port} with isolated HOME/ANTUMI_HOME=${home}`)

  app = await electron.launch({
    executablePath: electronBinary,
    args: [desktopRoot, `--user-data-dir=${userData}`],
    env: {
      ...cleanEnv,
      HOME: home,
      USERPROFILE: home,
      ANTUMI_HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local/share'),
      XDG_CACHE_HOME: path.join(home, '.cache')
    }
  })
  const page = await app.firstWindow({ timeout: 30_000 })
  const pageErrors = []
  page.on('pageerror', (error) => { pageErrors.push(error.message); console.log(`pageerror: ${error.message}`) })
  page.on('console', (message) => { if (message.type() === 'error') console.log(`console: ${message.text()}`) })
  page.setDefaultTimeout(20_000)

  await page.locator('button.statusbar-settings').waitFor({ timeout: 30_000 })
  await page.locator('button.statusbar-settings').click()
  const providersNav = page.locator('aside.settings-nav button.settings-nav-item').filter({ hasText: /服务商|Model providers|Provedores/i }).first()
  await providersNav.waitFor()
  await providersNav.click()
  await page.locator('.provider-settings').waitFor()
  await waitFor(async () => (await page.locator('.provider-item').count()) >= 2, 'seeded providers')
  console.log('connected built Electron desktop app (formal main/preload) to real core; provider settings visible')

  const runs = () => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []
  const readerSection = (form) => form.locator('section.provider-form-section', { has: page.locator('label.provider-quota-reader-toggle') })
  const segmentFor = (name) => page.locator('footer.statusbar button.usage-segment').filter({ has: page.locator(`[role="img"][aria-label="${name}"]`) })
  const waitNoRuns = async (count) => { await sleep(300); assert.equal(runs().length, count, 'saving or revoking never runs the reader') }

  async function configureAndAuthorize(name, profile, expectedRuns) {
    const row = page.locator('.provider-item').filter({ hasText: name }).first()
    await row.waitFor()
    await row.locator('button.agent-item-run').click()
    const form = page.locator('form.provider-settings-form')
    await form.waitFor()
    const section = readerSection(form)
    await section.waitFor()
    assert.ok(await section.isVisible(), 'local desktop main capability shows the reader section')
    await section.locator('label.provider-quota-reader-toggle input').check()
    const args = [readerScript, '--profile', profile, statePath, logPath]
    await section.locator('input.mono').fill(process.execPath)
    await section.locator('textarea').fill(args.join('\n'))
    const saveReader = section.locator('.provider-quota-reader-save button')
    await saveReader.waitFor()
    // The whole form still requires a model key; only the reader has its own save action.
    assert.equal(await form.locator('button[type="submit"]').isDisabled(), true, 'keyless whole-form save stays disabled')
    await waitFor(async () => !(await saveReader.isDisabled()), 'reader save enabled')
    await saveReader.click()
    const trust = section.locator('.provider-quota-reader-trust')
    await trust.locator('button').waitFor()
    await waitFor(async () => await saveReader.isDisabled(), 'reader saved baseline')
    await waitNoRuns(expectedRuns)
    await trust.locator('button').click()
    await waitFor(async () => !(await trust.locator('button').isDisabled()) && /撤销|Revoke|Revogar/i.test(await trust.innerText()), 'authorized reader state')
    await waitFor(() => runs().length === expectedRuns + 1, 'reader ran once after authorization')
    const segment = segmentFor(name)
    await segment.waitFor()
    return { form, section, segment, args }
  }

  // 1. keyRef: null keyless provider: reader-only save, local authorization, status bar card, manual
  // refresh through main's privileged usage.refresh, then revoke.
  const first = await configureAndAuthorize('Keyless Imported', 'keyless-ui', 0)
  const authorizedAt = Date.now()
  const firstRun = runs()[0]
  assert.deepEqual(firstRun.args, first.args.slice(1))
  assert.deepEqual(firstRun.antumiEnv, [])
  assert.equal(firstRun.hasProviderSecret, false)
  const firstBar = await first.segment.innerText()
  assert.match(firstBar, /20%/)
  assert.match(firstBar, /50%/)
  assert.match(firstBar, /12\.50 USD/)
  await first.segment.click()
  const dialog = page.locator('[role="dialog"]').filter({ hasText: 'Keyless Imported' }).first()
  await dialog.waitFor()
  assert.match(await dialog.innerText(), /Synthetic Plan/)
  assert.match(await dialog.innerText(), /12\.50 USD/)

  writeFileSync(statePath, JSON.stringify({
    output: {
      ...initial.output,
      windows: [{ ...initial.output.windows[0], usedPercent: 55 }, initial.output.windows[1]],
      wallet: { ...initial.output.wallet, balance: '7.25 USD' }
    }
  }))
  await sleep(Math.max(0, 31_500 - (Date.now() - authorizedAt)))
  await dialog.locator('button.usage-card-refresh').click()
  await waitFor(() => runs().length === 2, 'manual refresh ran the reader')
  await waitFor(async () => {
    const text = await dialog.innerText()
    return text.includes('55%') && text.includes('7.25 USD')
  }, 'refreshed status bar card')
  assert.match(await first.segment.innerText(), /55%/)
  assert.match(await first.segment.innerText(), /7\.25 USD/)
  console.log('desktop settings -> core authorization -> status bar -> manual refresh verified')

  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
  await first.section.locator('.provider-quota-reader-trust button').click()
  await waitFor(async () => /尚未授权|Not authorized|Não autorizado/i.test(await first.section.locator('.provider-quota-reader-trust').innerText()), 'revoked state')
  await waitFor(async () => (await first.segment.count()) === 0, 'status bar segment removed')
  await waitNoRuns(2)
  await first.form.locator('.provider-form-actions button.ghost').click()
  await first.form.waitFor({ state: 'detached' })

  // 2. keyRef present but its credential is gone: the desktop form can still save/authorize/revoke
  // the reader without asking for a key.
  writeFileSync(statePath, JSON.stringify(initial))
  const second = await configureAndAuthorize('Lost Key Imported', 'lost-ui', 2)
  const lostRun = runs()[2]
  assert.deepEqual(lostRun.args, second.args.slice(1))
  assert.equal(lostRun.hasProviderSecret, false)
  assert.match(await second.segment.innerText(), /20%/)
  assert.match(await second.segment.innerText(), /12\.50 USD/)
  await second.section.locator('.provider-quota-reader-trust button').click()
  await waitFor(async () => (await second.segment.count()) === 0, 'second status bar segment removed')
  await waitNoRuns(3)
  await second.form.locator('.provider-form-actions button.ghost').click()
  await second.form.waitFor({ state: 'detached' })
  console.log('both keyless shapes saved, authorized and revoked in the built Electron desktop app (formal main/preload)')

  assert.deepEqual(pageErrors, [])
  console.log(`OK: Electron desktop app (formal main/preload) -> settings authorization -> status bar -> manual refresh (${((Date.now() - coreStartedAt) / 1000).toFixed(1)}s)`)
} finally {
  await app?.close().catch?.(() => {})
  if (core) {
    killTree(core, 'SIGTERM')
    await waitFor(() => core.exitCode !== null, 'core exit', 3_000).catch(async () => {
      killTree(core, 'SIGKILL')
      await sleep(300)
    })
  }
  rmSync(home, { recursive: true, force: true })
}
