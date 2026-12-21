import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectRpc, PROTOCOL_VERSION, rpcSchemas, type ModelProviderInput } from '@antumi/protocol'
import { LOCAL_DESKTOP_ENV, LOCAL_DESKTOP_MARKER } from '@antumi/protocol/node'
import { AttachmentStore } from '../attachment-store'
import { ConversationService } from '../conversation-service'
import { ConversationStore } from '../conversation-store'
import { CredentialStore } from '../credential-store'
import { fakeChatDaemon } from '../fake-chat-agent'
import { ModelProviderStore, modelProvidersFor } from '../model-providers'
import { ProjectRegistry } from '../project-registry'
import { createRpcHandlers } from '../rpc-handlers'
import { startRpcServer, type Connection, type RpcHandlers } from '../rpc-server'
import { SourceService } from '../source-service'
import { TaskService } from '../task-service'
import { TaskStore } from '../task-store'
import { UsageService } from '../usage-service'
import { WorktreeService } from '../worktree-service'
import { PLAN_USAGE_READERS, PlanUsageService, externalPlanUsageReader } from './index'

const KEY = 'sk-model-secret-key-never-shown'
const models = [{ id: 'synthetic-model', label: null, contextWindow: null, maxOutput: null, efforts: [] }]
const custom = (changes: Partial<ModelProviderInput> = {}): ModelProviderInput => ({
  id: null, name: 'Synthetic Relay', preset: 'custom', models, defaultModel: 'synthetic-model', smallModel: 'synthetic-model',
  agents: ['claude'], apiKey: KEY,
  anthropic: { baseUrl: 'http://127.0.0.1:4000', auth: 'auth_token', env: {} }, openai: null, ...changes
})

const tempDirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function local(extra: Partial<Connection>): Connection {
  return {
    attached: new Set(), watching: new Set(), wiring: new Set(), browsing: new Set(), usageKinds: new Set(),
    notify() {}, onClose() { return () => {} }, ...extra
  }
}

describe('external quota over RPC', () => {
  it('authorizes locally, reads on schedule and manual refresh, keeps stale values and ignores late replies', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-external-flow-'))
    tempDirs.push(dir)
    const statePath = path.join(dir, 'state.json')
    const logPath = path.join(dir, 'runs.log')
    const readerScript = path.join(dir, 'synthetic-reader.mjs')
    writeFileSync(readerScript, `
      import { appendFileSync, readFileSync } from 'node:fs'
      const [statePath, logPath] = process.argv.slice(-2)
      appendFileSync(logPath, JSON.stringify({
        args: process.argv.slice(2),
        envHasSecret: Object.keys(process.env).includes('ANTUMI_TEST_SECRET')
      }) + '\\n')
      const state = JSON.parse(readFileSync(statePath, 'utf8'))
      if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs))
      if (state.stderr) process.stderr.write(state.stderr)
      if (state.exit) process.exit(state.exit)
      process.stdout.write(JSON.stringify(state.output))
    `)
    const resetAt = 1_800_100_000_000
    const reading = {
      plan: 'Synthetic Plan',
      windows: [
        { kind: 'session', usedPercent: 20, windowMinutes: 300, resetsAt: resetAt },
        { kind: 'weekly', usedPercent: 50, windowMinutes: 10_080, resetsAt: null }
      ],
      wallet: { balance: '12.50 USD', hasCredits: true, unlimited: false, toppedUp: '10.00 USD', granted: '2.50 USD' }
    }
    writeFileSync(statePath, JSON.stringify({ output: reading }))
    vi.stubEnv('ANTUMI_TEST_SECRET', 'must-not-reach-the-reader')
    vi.stubEnv(LOCAL_DESKTOP_ENV, LOCAL_DESKTOP_MARKER)

    const credentials = new CredentialStore(path.join(dir, 'credentials.json'))
    await credentials.load()
    const database = path.join(dir, 'antumi.db')
    const tasks = new TaskStore(database)
    const conversationsStore = new ConversationStore(database)
    const projects = new ProjectRegistry(database)
    const attachments = new AttachmentStore(path.join(dir, 'attachments'))
    const conversations = new ConversationService(conversationsStore, fakeChatDaemon(), path.join(dir, 'sessions'), () => {}, projects, attachments)
    const worktreesRoot = path.join(dir, 'worktrees')
    const taskService = new TaskService(tasks, projects, worktreesRoot, () => {}, attachments, conversations)
    const worktrees = new WorktreeService(worktreesRoot, taskService, () => {})
    const sources = new SourceService([], undefined!, undefined!, undefined!, taskService, tasks, attachments, undefined!)
    const clock = { now: 1_800_000_000_000 }
    let server: Awaited<ReturnType<typeof startRpcServer>> | undefined
    let seq = 0
    let planUsage: PlanUsageService | undefined
    const providers = new ModelProviderStore(path.join(dir, 'model-providers.json'), credentials, (list) => {
      server?.connections.forEach((connection) => connection.notify('modelProviders.changed', { providers: modelProvidersFor(connection, list) }))
      planUsage?.sync()
    }, (kind) => `${kind}-${++seq}`)
    await providers.load()
    planUsage = new PlanUsageService(PLAN_USAGE_READERS, () => providers.planUsageTargets(), (id, identity, value) => providers.setPlanUsage(id, identity, value), () => clock.now, externalPlanUsageReader)
    const usage = new UsageService({}, () => {})
    usage.onManualRefresh(() => void planUsage?.refresh())
    const handlers: RpcHandlers = createRpcHandlers(
      taskService, conversations, projects, undefined!, undefined!, usage, sources,
      { store: attachments, uploads: undefined! }, undefined!, worktrees, undefined!, undefined!,
      undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!, undefined!,
      undefined!, undefined!, undefined!, () => {}, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, providers
    )
    server = await startRpcServer({ port: 0, token: 'quota-flow', handlers })
    planUsage.start()
    const client = await connectRpc(`ws://127.0.0.1:${server.port}/?token=quota-flow`)
    try {
      const quotaReader = { enabled: true, command: process.execPath, args: [readerScript, '--profile', 'a b', statePath, logPath] }
      const saved = await client.call('modelProviders.save', custom({ quotaReader }))
      expect(saved).toMatchObject({ quotaReader, quotaReaderAuthorized: false })
      expect(saved.planUsage).toBeUndefined()
      expect(existsSync(logPath)).toBe(false)

      // Desktop's explicit local authorization is bound to the exact saved program and arguments.
      const authorized = await client.call('modelProviders.authorizeQuotaReader', { id: saved.id, command: quotaReader.command, args: quotaReader.args })
      expect(authorized.quotaReaderAuthorized).toBe(true)
      await vi.waitFor(() => expect(providers.get(saved.id)?.planUsage).toMatchObject({
        status: 'ok', plan: 'Synthetic Plan', updatedAt: clock.now,
        windows: [
          { kind: 'session', model: null, usedPercent: 20, windowMinutes: 300, resetsAt: resetAt, labelFromMinutes: true },
          { kind: 'weekly', model: null, usedPercent: 50, windowMinutes: 10_080, resetsAt: null, labelFromMinutes: true }
        ],
        wallet: { balance: '12.50 USD', hasCredits: true, unlimited: false, toppedUp: '10.00 USD', granted: '2.50 USD' }
      }))
      const runs = () => readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; envHasSecret: boolean })
      expect(runs()).toHaveLength(1)
      expect(runs()[0]?.args).toEqual(quotaReader.args.slice(1))
      expect(runs()[0]?.envHasSecret).toBe(false)

      // A manual refresh runs the reader again at the next allowed time and updates the reading.
      const refreshed = { ...reading, windows: [{ ...reading.windows[0], usedPercent: 55 }, reading.windows[1]], wallet: { ...reading.wallet, balance: '7.25 USD' } }
      writeFileSync(statePath, JSON.stringify({ output: refreshed }))
      clock.now += 31_000
      await client.call('usage.refresh', {})
      await vi.waitFor(() => expect(providers.get(saved.id)?.planUsage).toMatchObject({
        status: 'ok', updatedAt: clock.now, windows: [{ usedPercent: 55 }, { usedPercent: 50 }],
        wallet: { balance: '7.25 USD' }
      }))
      const lastSuccessAt = clock.now

      // A failed run keeps the last good numbers, marks them stale with their real time, and echoes no stderr.
      writeFileSync(statePath, JSON.stringify({ exit: 1, stderr: 'sk-secret-stderr-never-echoed' }))
      clock.now += 31_000
      await client.call('usage.refresh', {})
      await vi.waitFor(() => expect(providers.get(saved.id)?.planUsage).toMatchObject({ status: 'error', error: 'request-failed' }))
      const failed = providers.get(saved.id)?.planUsage
      expect(failed).toEqual({
        status: 'error', error: 'request-failed', plan: 'Synthetic Plan', updatedAt: lastSuccessAt,
        windows: [
          { kind: 'session', model: null, usedPercent: 55, windowMinutes: 300, resetsAt: resetAt, labelFromMinutes: true },
          { kind: 'weekly', model: null, usedPercent: 50, windowMinutes: 10_080, resetsAt: null, labelFromMinutes: true }
        ],
        wallet: { balance: '7.25 USD', hasCredits: true, unlimited: false, toppedUp: '10.00 USD', granted: '2.50 USD' }
      })
      expect(JSON.stringify(failed)).not.toContain('sk-secret-stderr-never-echoed')

      // Revoking drops the reading and stops further runs.
      const revoked = await client.call('modelProviders.revokeQuotaReader', { id: saved.id })
      expect(revoked.quotaReaderAuthorized).toBe(false)
      expect(providers.get(saved.id)?.planUsage).toBeUndefined()
      const runsAfterRevoke = runs().length
      writeFileSync(statePath, JSON.stringify({ output: reading }))
      clock.now += 31_000
      await client.call('usage.refresh', {})
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(runs()).toHaveLength(runsAfterRevoke)
      expect(providers.get(saved.id)?.planUsage).toBeUndefined()

      // A provider without a model key is read too once its reader is authorized locally.
      const keyless = await providers.save(custom({
        name: 'Keyless Relay', apiKey: null,
        quotaReader: { enabled: true, command: process.execPath, args: [readerScript, '--profile', 'keyless', statePath, logPath] }
      }), { allowMissingKey: true })
      expect(keyless.hasKey).toBe(false)
      await client.call('modelProviders.authorizeQuotaReader', { id: keyless.id, command: process.execPath, args: keyless.quotaReader?.args ?? [] })
      await vi.waitFor(() => expect(providers.get(keyless.id)?.planUsage).toMatchObject({ status: 'ok', plan: 'Synthetic Plan' }))

      // Changing the program while a read is in flight drops trust and ignores the late result.
      writeFileSync(statePath, JSON.stringify({ delayMs: 300, output: reading }))
      const delayedArgs = [readerScript, '--profile', 'delayed', statePath, logPath]
      await client.call('modelProviders.save', custom({ id: saved.id, apiKey: null, quotaReader: { enabled: true, command: process.execPath, args: delayedArgs } }))
      await client.call('modelProviders.authorizeQuotaReader', { id: saved.id, command: process.execPath, args: delayedArgs })
      await vi.waitFor(() => expect(runs()).toHaveLength(runsAfterRevoke + 2))
      const changedArgs = [readerScript, '--profile', 'changed', statePath, logPath]
      const changed = await client.call('modelProviders.save', custom({ id: saved.id, apiKey: null, quotaReader: { enabled: true, command: process.execPath, args: changedArgs } }))
      expect(changed.quotaReaderAuthorized).toBe(false)
      expect(providers.get(saved.id)?.planUsage).toBeUndefined()
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(providers.get(saved.id)?.planUsage).toBeUndefined()

      // An existing keyless provider is readable and can be configured, changed, disabled, cleared,
      // authorized and revoked from normal save/authorize RPCs without filling in a model key.
      const keylessRpc = await providers.save(custom({ name: 'Imported Keyless', apiKey: null }), { allowMissingKey: true })
      const keylessReader = { enabled: true, command: process.execPath, args: [readerScript, '--profile', 'rpc-keyless', statePath, logPath] }
      const keylessSaved = await client.call('modelProviders.save', custom({ id: keylessRpc.id, name: 'Imported Keyless', apiKey: null, quotaReader: keylessReader }))
      expect(keylessSaved).toMatchObject({ hasKey: false, quotaReader: keylessReader, quotaReaderAuthorized: false })
      await client.call('modelProviders.authorizeQuotaReader', { id: keylessRpc.id, command: keylessReader.command, args: keylessReader.args })
      expect(providers.get(keylessRpc.id)?.quotaReaderAuthorized).toBe(true)
      expect((await client.call('modelProviders.revokeQuotaReader', { id: keylessRpc.id })).quotaReaderAuthorized).toBe(false)
      await client.call('modelProviders.authorizeQuotaReader', { id: keylessRpc.id, command: keylessReader.command, args: keylessReader.args })
      const keylessChanged = { ...keylessReader, args: [readerScript, '--profile', 'rpc-keyless-2', statePath, logPath] }
      expect((await client.call('modelProviders.save', custom({ id: keylessRpc.id, name: 'Imported Keyless', apiKey: null, quotaReader: keylessChanged }))).quotaReaderAuthorized).toBe(false)
      const keylessDisabled = await client.call('modelProviders.save', custom({ id: keylessRpc.id, name: 'Imported Keyless', apiKey: null, quotaReader: { ...keylessChanged, enabled: false } }))
      expect(keylessDisabled).toMatchObject({ hasKey: false, quotaReaderAuthorized: false })
      const keylessCleared = await client.call('modelProviders.save', custom({ id: keylessRpc.id, name: 'Imported Keyless', apiKey: null, quotaReader: null }))
      expect(keylessCleared.hasKey).toBe(false)
      expect(keylessCleared.quotaReader).toBeUndefined()
      await expect(client.call('modelProviders.save', custom({ name: 'New Keyless', apiKey: null }))).rejects.toMatchObject({ reason: 'model-provider-key-missing' })

      // Phones and channel tools cannot grant or revoke local trust even if they reach the handler.
      const params = { id: saved.id, command: quotaReader.command, args: quotaReader.args }
      for (const connection of [
        local({ mobile: { deviceId: 'phone-1', access: 'operate' } }),
        local({ channelTools: { conversationId: 'conversation-1' } })
      ]) {
        expect(() => handlers['modelProviders.authorizeQuotaReader'](params, connection)).toThrow(expect.objectContaining({ reason: 'model-provider-local-only' }))
        expect(() => handlers['modelProviders.revokeQuotaReader']({ id: saved.id }, connection)).toThrow(expect.objectContaining({ reason: 'model-provider-local-only' }))
      }

      // Restarting the same authorized configuration on a backend without the local launch marker
      // neither advertises the feature nor authorizes or runs the reader.
      await client.call('modelProviders.authorizeQuotaReader', { id: saved.id, command: process.execPath, args: changedArgs })
      await vi.waitFor(() => expect(runs().some((run) => run.args.includes('changed'))).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 350))
      const runsBeforeRemote = runs().length
      vi.stubEnv(LOCAL_DESKTOP_ENV, '')
      const hello = await handlers['system.hello'](rpcSchemas['system.hello'].params.parse({ protocolVersion: PROTOCOL_VERSION }), local({}))
      expect(hello.features).not.toContain('external-quota-reader')
      expect(() => handlers['modelProviders.authorizeQuotaReader'](params, local({}))).toThrow(expect.objectContaining({ reason: 'model-provider-local-only' }))
      const remoteProviders = new ModelProviderStore(path.join(dir, 'model-providers.json'), credentials)
      await remoteProviders.load()
      expect(remoteProviders.get(saved.id)?.quotaReaderAuthorized).toBe(false)
      const remotePlan = new PlanUsageService(PLAN_USAGE_READERS, () => remoteProviders.planUsageTargets(), (id, identity, value) => remoteProviders.setPlanUsage(id, identity, value), () => clock.now, externalPlanUsageReader)
      remotePlan.start()
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(runs()).toHaveLength(runsBeforeRemote)
      expect(remotePlan.get(saved.id)).toBeUndefined()
      await remotePlan.stop()
      vi.stubEnv(LOCAL_DESKTOP_ENV, LOCAL_DESKTOP_MARKER)
      const localHello = await handlers['system.hello'](rpcSchemas['system.hello'].params.parse({ protocolVersion: PROTOCOL_VERSION }), local({}))
      expect(localHello.features).toContain('external-quota-reader')
    } finally {
      client.close()
      await client.closed
      await planUsage.stop()
      await server.close()
      tasks.close()
      conversationsStore.close()
    }
  }, 20_000)
})
