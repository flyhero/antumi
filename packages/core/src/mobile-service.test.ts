import { createHash, createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { base64Url, decodeChatLink, decodePairingCode, type Conversation, type MobileWebPushSubscription } from '@antumi/protocol'
import type { CoreToGateway, GatewayToCore } from './gateway-ipc'
import { MobileService, type GatewayLauncher } from './mobile-service'
import type { HarmonyNotice } from './harmony-push'
import { MobileSettings, MobileStore } from './mobile-store'
import type { Connection } from './rpc-server'
import { TaskStore } from './task-store'

const conversation = (chat: Conversation['chat'], extra: Partial<Conversation> = {}): Conversation => ({
  id: '11111111-1111-4111-8111-111111111111', title: 'Fix the export', titleLocked: false, agent: 'claude', workspacePath: '/w', projectPaths: ['/w'],
  managedWorkspace: false, sessionId: 's1', createdAt: 1, updatedAt: 1, chat, ...extra
})

const phone = (deviceId: string): Connection => ({
  attached: new Set(), watching: new Set(), browsing: new Set(), wiring: new Set(), usageKinds: new Set(),
  notify() {}, onClose: () => () => {}, mobile: { deviceId, access: 'view' }
})

// The phone's side of a push endpoint: its keys, and reading what was pushed to them (RFC 8291).
function pushReceiver(endpoint: string) {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const auth = randomBytes(16)
  const subscription: MobileWebPushSubscription = { endpoint, p256dh: base64Url.encode(ecdh.getPublicKey()), auth: base64Url.encode(auth) }
  const read = (body: Uint8Array): unknown => {
    const data = Buffer.from(body)
    const salt = data.subarray(0, 16)
    const sender = data.subarray(21, 21 + data.readUInt8(20))
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), sender])
    const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(sender), auth, info, 32))
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
    const sealed = data.subarray(21 + sender.length)
    const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
    decipher.setAuthTag(sealed.subarray(-16))
    const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
    return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString('utf8'))
  }
  return { subscription, read }
}

describe('MobileService', () => {
  let dir: string
  let tasks: TaskStore
  let store: MobileStore
  let posts: { url: string; body: string; click: string | null }[]
  let pushes: { endpoint: string; headers: Record<string, string>; body: Uint8Array }[]
  let pushStatus: number | Promise<number>
  let harmony: { token: string; notice: HarmonyNotice }[]
  let harmonyAnswer: 'sent' | 'gone'
  let replies: Record<string, string>
  let launches: number
  let sent: CoreToGateway[]
  let service: MobileService
  let emit: (message: GatewayToCore) => void
  let bridgeFeatures: string[] | null
  let reject: Set<string>
  // Pretend the commit reached the bridge but its answer was lost on the way back.
  let holdCommit: boolean

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-mobile-service-'))
    tasks = new TaskStore(path.join(dir, 'antumi.db'))
    store = new MobileStore(path.join(dir, 'antumi.db'))
    posts = []
    pushes = []
    pushStatus = 201
    harmony = []
    harmonyAnswer = 'sent'
    replies = {}
    launches = 0
    sent = []
    bridgeFeatures = null
    reject = new Set()
    holdCommit = false
    let toCore: (message: GatewayToCore) => void = () => {}
    const launch: GatewayLauncher = (onMessage) => {
      launches += 1
      toCore = onMessage
      setImmediate(() => onMessage({ type: 'listening', port: 7820 }))
      // The gateway and a bridge that answers every prepare and commit, like the bundled link.
      return {
        send: (message) => {
          sent.push(message)
          if (message.type === 'bridge') bridgeFeatures = null
          if (message.type !== 'bridgeNotify' || !bridgeFeatures?.includes('notify-v3')) return
          if (holdCommit && message.phase === 'commit') return
          const accepted = (message.notify ?? []).map((device) => device.id).filter((id) => !reject.has(id))
          setImmediate(() => onMessage({ type: 'notifyStatus', phase: message.phase, version: message.version, accepted, rejected: [] }))
        },
        stop() {}
      }
    }
    service = new MobileService(store, {
      dir: path.join(dir, 'mobile'), connections: () => [], changed() {}, launch,
      addresses: async () => ['192.168.1.2'], post: async (url, body, click) => { posts.push({ url, body, click }) },
      webPush: async (endpoint, headers, body) => { pushes.push({ endpoint, headers, body }); return pushStatus },
      harmonyPush: async (token, notice) => { harmony.push({ token, notice }); return harmonyAnswer },
      turnReply: (conversationId, turn) => replies[`${conversationId}/${turn.stageId}/${turn.id}`] ?? '',
      relay: { obtain: async () => '/bin/wireproxy', launch: () => ({ stop() {} }), probe: async () => null, port: async () => 40000 }
    })
    emit = (message) => {
      if (message.type === 'bridge') bridgeFeatures = message.state === 'connected' ? message.features ?? [] : null
      toCore(message)
    }
  })

  afterEach(() => {
    service.stop()
    store.close()
    tasks.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('browses only a shared project directory and checks it again after sharing stops', async () => {
    const root = path.join(await realpath(dir), 'shared')
    mkdirSync(root)
    const project = path.join(root, 'new-project')
    mkdirSync(project)
    const outside = path.join(dir, 'shared-other')
    mkdirSync(outside)
    symlinkSync(outside, path.join(root, 'linked'), 'junction')
    await expect(service.projectFolders()).rejects.toMatchObject({ reason: 'mobile-folder-not-shared' })
    await service.setProjectRoot(root)
    expect(store.settings().projectRoot).toBe(root)
    expect(await service.projectFolders()).toEqual({ path: root, folders: [project] })
    expect(await service.sharedProject(project)).toBe(project)
    await expect(service.sharedProject(outside)).rejects.toMatchObject({ reason: 'mobile-folder-not-shared' })
    await expect(service.projectFolders(path.join(root, 'linked'))).rejects.toMatchObject({ reason: 'mobile-folder-not-shared' })
    await expect(service.sharedProject(path.join(root, 'missing'))).rejects.toMatchObject({ reason: 'mobile-folder-unavailable' })
    await service.setProjectRoot(null)
    await expect(service.sharedProject(project)).rejects.toMatchObject({ reason: 'mobile-folder-not-shared' })
  })

  it('keeps the other settings when a stored shared folder is unreadable', () => {
    expect(MobileSettings.parse({ enabled: true, port: 7311, pushUrl: null, projectRoot: 5, extraHosts: [], subscriptions: {} })).toMatchObject({ enabled: true, projectRoot: null })
    expect(MobileSettings.parse({ enabled: true, port: 7311, pushUrl: null, extraHosts: [], subscriptions: {} })).toMatchObject({ enabled: true, projectRoot: null })
  })

  it('keeps its settings, and starts the gateway only once turned on', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    expect(launches).toBe(0)
    await service.setEnabled(true)
    expect(launches).toBe(1)
    expect(store.settings()).toMatchObject({ enabled: true })
    await expect(service.beginPairing()).rejects.toMatchObject({ reason: 'mobile-not-running' })
    await new Promise((resolve) => setImmediate(resolve))
    const pairing = await service.beginPairing()
    expect(pairing.uri).toMatch(/^antumi:\/\/pair\?p=/)
    expect(service.status()).toMatchObject({ state: 'running', addresses: ['192.168.1.2'], pairing: { id: pairing.id, request: null } })
  })

  it('gives phones the user\'s own addresses after the computer\'s, in the code and on each connection', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    service.setExtraHosts(['10.77.0.2', 'relay.example.com', '10.77.0.2'])
    expect(sent.filter((message) => message.type === 'hosts').at(-1)).toEqual({ type: 'hosts', hosts: ['192.168.1.2', '10.77.0.2', 'relay.example.com'] })
    expect(store.settings().extraHosts).toEqual(['10.77.0.2', 'relay.example.com'])
    const pairing = await service.beginPairing()
    expect(decodePairingCode(pairing.uri)?.hosts).toEqual(['192.168.1.2', '10.77.0.2', 'relay.example.com'])
    expect(service.status()).toMatchObject({ addresses: ['192.168.1.2', '10.77.0.2', 'relay.example.com'], extraHosts: ['10.77.0.2', 'relay.example.com'] })
  })

  it('gives phones the relay\'s address once it is set up, and its setup only then', async () => {
    expect(() => service.relaySetup()).toThrow(expect.objectContaining({ reason: 'mobile-relay-unset' }))
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    await service.setRelay('8.159.153.95', 51820)
    expect(service.status()).toMatchObject({ addresses: ['192.168.1.2', '10.77.0.2'], relay: { server: '8.159.153.95', address: '10.77.0.2' } })
    expect(decodePairingCode((await service.beginPairing()).uri)?.hosts).toEqual(['192.168.1.2', '10.77.0.2'])
    expect(service.relaySetup().phoneConfig).toContain('Endpoint = 8.159.153.95:51820')
    await service.removeRelay()
    expect(service.status()).toMatchObject({ addresses: ['192.168.1.2'], relay: null })
  })

  it('gives phones the bridge in the code once it is set up, and tells the gateway where it is', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    await service.setBridge('8.159.153.95')
    const told = sent.filter((message) => message.type === 'bridge').at(-1)
    expect(told).toMatchObject({ type: 'bridge', bridge: { address: '8.159.153.95' } })
    const bridges = decodePairingCode((await service.beginPairing()).uri)?.bridges ?? []
    expect(bridges).toHaveLength(1)
    expect(bridges[0]).toMatch(/^ws:\/\/8\.159\.153\.95:7830\/v1\/phone\/[A-Za-z0-9_-]{22}$/)
    expect(service.status().bridge).toMatchObject({ address: '8.159.153.95', state: 'connecting' })
    await service.removeBridge()
    expect(sent.filter((message) => message.type === 'bridge').at(-1)).toEqual({ type: 'bridge', bridge: null })
    expect(service.status().bridge).toBeNull()
  })

  it('hands a phone\'s notice over only after that phone acknowledges, and never one phone\'s choice for another', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    const b = { id: 'E'.repeat(22), name: 'Phone B', platform: 'android' as const, publicKey: 'b'.repeat(43), access: 'view' as const, pairedAt: 2 }
    store.add(a)
    store.add(b)
    await service.setBridge('8.159.153.95')
    const lastNotify = () => sent.filter((message) => message.type === 'bridgeNotify').at(-1) as { notify: { id: string; url: string; recovery: boolean }[] | null; phase: string }
    const prepare = () => sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number; notify: { id: string }[] | null }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
    const acknowledge = async (deviceId: string) => {
      await settle()
      await service.ackOfflineAlerts(deviceId, prepare().version)
      await settle()
    }
    // Before the bridge can take it, the phone keeps its own notice: no ownership until a commit.
    expect(await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')).toMatchObject({ enabled: true, recovery: true, relay: false })
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    // The bridge says it takes handoffs: core validates every destination but installs none.
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await settle()
    expect(lastNotify()).toMatchObject({ phase: 'prepare' })
    expect(prepare().notify).toEqual([expect.objectContaining({ id: a.id, url: 'https://ntfy.sh/phone-a' })])
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    expect(sent.some((message) => message.type === 'bridgeNotify' && message.phase === 'commit')).toBe(false)
    // Only the phone's own acknowledgement lets core commit its destination.
    await acknowledge(a.id)
    expect(store.device(a.id)!.notifyRelay).toBe(true)
    expect(service.status().devices.find((each) => each.id === a.id)).toMatchObject({ offlineAlerts: true, offlineRecovery: true })
    expect(lastNotify()).toMatchObject({ phase: 'commit' })
    expect(lastNotify().notify).toEqual([expect.objectContaining({ id: a.id, url: 'https://ntfy.sh/phone-a', recovery: true })])
    // B asks for no recovery; each phone has its own recipient, never the computer-wide topic.
    await service.setOfflineAlerts(b.id, true, false, 'https://ntfy.sh/phone-b')
    await acknowledge(b.id)
    expect(store.device(b.id)!.notifyRelay).toBe(true)
    expect(lastNotify().notify).toEqual([expect.objectContaining({ id: b.id, url: 'https://ntfy.sh/phone-b', recovery: false })])
    expect(service.status().bridge).toMatchObject({ notify: true })
    // A stopped asking: only A leaves the list; B's grant and choice are untouched.
    expect(await service.setOfflineAlerts(a.id, false, false)).toMatchObject({ enabled: false, recovery: false, relay: false })
    await settle()
    expect(lastNotify().notify).toEqual([expect.objectContaining({ id: b.id, url: 'https://ntfy.sh/phone-b' })])
    // A phone with no topic of its own keeps its local notice even when the bridge can push.
    expect(await service.setOfflineAlerts(a.id, true, true, null)).toMatchObject({ enabled: true, relay: false })
    await settle()
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    // Revoking B withdraws the last grant too.
    service.revoke(b.id)
    await settle()
    expect(lastNotify()).toMatchObject({ phase: 'prepare' })
    expect(lastNotify().notify).toBeNull()
  })

  it('keeps a phone local until it acknowledges, even if the bridge accepted its destination', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The bridge accepted it in the prepare; without the phone's ack it is not installed.
    const prepares = sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare')
    expect(prepares.at(-1)).toMatchObject({ notify: [expect.objectContaining({ id: a.id })] })
    expect(sent.some((message) => message.type === 'bridgeNotify' && message.phase === 'commit')).toBe(false)
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    // The ack is idempotent once the bridge has installed it.
    const version = (prepares.at(-1) as { version: number }).version
    expect(await service.ackOfflineAlerts(a.id, version)).toMatchObject({ relay: true, state: 'owned' })
    expect(await service.ackOfflineAlerts(a.id, version)).toMatchObject({ relay: true, state: 'owned' })
  })

  it('keeps a phone armed when its commit answer is lost and the bridge goes away', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const prepare = sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number }
    holdCommit = true
    const ack = service.ackOfflineAlerts(a.id, prepare.version)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The commit was sent and may have installed the destination; only its answer is missing.
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    emit({ type: 'bridge', state: 'failed', error: 'reset' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // The phone must not resume its own notice while the bridge may hold the destination.
    expect(await ack).toMatchObject({ relay: false, state: 'arming', pending: true })
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    // A reconnected bridge re-registers; the next acknowledgement installs it, once, and owns it.
    holdCommit = false
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const next = (sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number }).version
    expect(next).toBeGreaterThan(prepare.version)
    expect(await service.ackOfflineAlerts(a.id, next)).toMatchObject({ relay: true, state: 'owned', pending: false })
    expect(sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'commit')).toHaveLength(2)
  })

  it('refuses a second phone on an equivalent topic, keeping the one that had it', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    const b = { id: 'E'.repeat(22), name: 'Phone B', platform: 'android' as const, publicKey: 'b'.repeat(43), access: 'view' as const, pairedAt: 2 }
    store.add(a)
    store.add(b)
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/shared')
    await expect(service.setOfflineAlerts(b.id, true, false, 'https://NTFY.sh/a/../shared')).rejects.toMatchObject({ reason: 'mobile-offline-topic-taken' })
    expect(store.device(a.id)).toMatchObject({ offlineAlerts: true, notifyUrl: 'https://ntfy.sh/shared' })
    expect(store.device(b.id)).toMatchObject({ offlineAlerts: false, notifyUrl: null })
    await expect(service.setOfflineAlerts(b.id, true, false, 'ftp://ntfy.sh/shared')).rejects.toMatchObject({ reason: 'mobile-offline-topic-invalid' })
  })

  it('keeps a confirmed handoff when the control link merely blips, and re-registers it on return', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const version = (sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number }).version
    await service.ackOfflineAlerts(a.id, version)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.device(a.id)!.notifyRelay).toBe(true)
    // A lost control connection does not take ownership back: the bridge may still post.
    emit({ type: 'bridge', state: 'failed', error: 'reset' })
    expect(store.device(a.id)!.notifyRelay).toBe(true)
    const before = sent.filter((message) => message.type === 'bridgeNotify').length
    // Back: core registers the standing request again without the phone asking.
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.device(a.id)!.notifyRelay).toBe(true)
    expect(sent.filter((message) => message.type === 'bridgeNotify').length).toBeGreaterThan(before)
  })

  it('restores each phone\'s confirmed handoff after core starts again', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await service.ackOfflineAlerts(a.id, (sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number }).version)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.device(a.id)!.notifyRelay).toBe(true)
    service.stop()

    const sentAgain: CoreToGateway[] = []
    let toCore: (message: GatewayToCore) => void = () => {}
    let features: string[] | null = null
    const restarted = new MobileService(store, {
      dir: path.join(dir, 'mobile'), connections: () => [], changed() {},
      addresses: async () => ['192.168.1.2'],
      launch: (onMessage) => {
        toCore = onMessage
        setImmediate(() => onMessage({ type: 'listening', port: 7820 }))
        return {
          send: (message) => {
            sentAgain.push(message)
            if (message.type === 'bridge') features = null
            if (message.type !== 'bridgeNotify' || !features?.includes('notify-v3')) return
            const accepted = (message.notify ?? []).map((device) => device.id)
            setImmediate(() => onMessage({ type: 'notifyStatus', phase: message.phase, version: message.version, accepted, rejected: [] }))
          },
          stop() {}
        }
      },
      relay: { obtain: async () => '/bin/wireproxy', launch: () => ({ stop() {} }), probe: async () => null, port: async () => 40000 }
    })
    try {
      // The setting was on, so a cold start launches the gateway and registers the phone again.
      await restarted.start('ws://127.0.0.1:1/?token=t')
      await new Promise((resolve) => setImmediate(resolve))
      features = ['notify-v3']
      toCore({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(store.device(a.id)!.notifyRelay).toBe(true)
      const commit = sentAgain.filter((message) => message.type === 'bridgeNotify').at(-1)
      expect(commit).toMatchObject({ phase: 'commit', notify: [expect.objectContaining({ id: a.id, url: 'https://ntfy.sh/phone-a' })] })
    } finally {
      restarted.stop()
    }
  })

  it('keeps a phone local when the bridge rejects its destination', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    reject.add(a.id)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await service.ackOfflineAlerts(a.id, (sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number }).version)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    expect(await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')).toMatchObject({ relay: false })
  })

  it('keeps a phone on its own notice when the bridge only knows an older handoff', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v2'] })
    expect(await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')).toMatchObject({ relay: false })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    expect(service.status().bridge).toMatchObject({ notify: false })
  })

  it('confirms the withdrawal with the old bridge before letting go of it', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await service.ackOfflineAlerts(a.id, (sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number }).version)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.device(a.id)!.notifyRelay).toBe(true)
    await service.removeBridge()
    expect(store.device(a.id)!.notifyRelay).toBe(false)
    const withdraw = sent.findLastIndex((message) => message.type === 'bridgeNotify' && message.notify === null)
    const detached = sent.findLastIndex((message) => message.type === 'bridge' && message.bridge === null)
    // The commit that drops the phone reaches the gateway before the bridge connection is closed.
    expect(withdraw).toBeGreaterThanOrEqual(0)
    expect(detached).toBeGreaterThan(withdraw)
  })

  it('keeps the bridge configured when it cannot confirm it dropped the phones', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const a = { id: 'D'.repeat(22), name: 'Phone A', platform: 'android' as const, publicKey: 'a'.repeat(43), access: 'operate' as const, pairedAt: 1 }
    store.add(a)
    await service.setBridge('8.159.153.95')
    emit({ type: 'bridge', state: 'connected', error: null, features: ['notify-v3'] })
    await service.setOfflineAlerts(a.id, true, true, 'https://ntfy.sh/phone-a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await service.ackOfflineAlerts(a.id, (sent.filter((message) => message.type === 'bridgeNotify' && message.phase === 'prepare').at(-1) as { version: number }).version)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(store.device(a.id)!.notifyRelay).toBe(true)
    // The control link is gone: nothing can confirm the old bridge dropped this phone.
    emit({ type: 'bridge', state: 'failed', error: 'reset' })
    await expect(service.removeBridge()).rejects.toMatchObject({ reason: 'mobile-bridge-revoke-pending' })
    expect(service.status().bridge).not.toBeNull()
    // Turning the notice off says it could not be confirmed yet rather than claiming it is done.
    expect(await service.setOfflineAlerts(a.id, false, false)).toMatchObject({ enabled: false, relay: false, pending: true })
  })

  it('pushes only that something happened, once, and only with an address set', () => {
    const idle = conversation({ turn: 'running' })
    const waiting = conversation({ turn: 'awaiting', request: { requestId: 'r1', kind: 'approval', tool: 'Bash', title: 'rm -rf build', decisions: ['allow', 'deny'], open: 1 } })
    service.conversationChanged(idle, () => false)
    service.conversationChanged(waiting, () => false)
    expect(posts).toEqual([])
    service.setPushUrl('https://ntfy.sh/antumi-test')
    service.conversationChanged(idle, () => false)
    service.conversationChanged(waiting, () => false)
    service.conversationChanged(idle, () => false)
    service.conversationChanged(waiting, () => false)
    expect(posts).toEqual([{ url: 'https://ntfy.sh/antumi-test', body: '有会话在等你确认或回答', click: null }])
    expect(posts[0]!.body).not.toContain('rm -rf')
  })

  it('opens the conversation on this computer when the push is tapped', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const computer = decodePairingCode((await service.beginPairing()).uri)!.key
    service.setPushUrl('https://ntfy.sh/antumi-test')
    const running = conversation({ turn: 'running' })
    service.conversationChanged(running, () => false)
    service.conversationChanged(conversation({ turn: 'idle' }), () => false)
    expect(posts).toHaveLength(1)
    expect(decodeChatLink(posts[0]!.click!)).toEqual({ computer, conversation: running.id })
  })

  it('pushes each completed turn once and skips interrupted turns', () => {
    service.setPushUrl('https://ntfy.sh/antumi-test')
    const running = { ...conversation({ turn: 'running' }), lastTurn: null }
    const idle = conversation({ turn: 'idle' })
    const interrupted = { ...idle, lastTurn: { stageId: 's', id: 'interrupted', state: 'interrupted' as const } }
    const first = { ...idle, lastTurn: { stageId: 's', id: 'first', state: 'completed' as const } }
    const second = { ...idle, lastTurn: { stageId: 's', id: 'second', state: 'completed' as const } }
    for (const state of [running, interrupted, first, { ...first }, second, { ...first }]) {
      service.conversationChanged(state, () => false)
    }
    expect(posts.map((post) => post.body)).toEqual(['有会话本轮结束了', '有会话本轮结束了'])
  })

  it('pushes the title, encrypted, to a phone\'s own endpoint, until it is gone', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const computer = decodePairingCode((await service.beginPairing()).uri)!.key
    store.add({ id: 'd1', name: 'Pixel', platform: 'android', publicKey: 'pk1', access: 'view', pairedAt: 1 })
    await expect(service.pushKey(phone('d1'))).resolves.toEqual({ key: expect.stringMatching(/^B[A-Za-z0-9_-]{86}$/) })
    expect(() => service.setPush({ ...phone('d1'), mobile: undefined }, null)).toThrow(/phone/)
    const receiver = pushReceiver('https://ntfy.example/upAbc?up=1')
    service.setPush(phone('d1'), receiver.subscription)
    expect(service.status().devices).toMatchObject([{ id: 'd1', push: true }])
    const running = conversation({ turn: 'running' })
    service.conversationChanged(running, () => false)
    service.conversationChanged(conversation({ turn: 'idle' }), () => false)
    await vi.waitFor(() => expect(pushes).toHaveLength(1))
    expect(posts).toEqual([])
    expect(pushes[0]!.endpoint).toBe('https://ntfy.example/upAbc?up=1')
    expect(pushes[0]!.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', Authorization: expect.stringMatching(/^vapid t=.+, k=B/) })
    expect(receiver.read(pushes[0]!.body)).toEqual({ v: 1, c: computer, id: running.id, alert: 'finished', title: 'Fix the export' })
    pushStatus = 410
    service.conversationChanged(conversation({ turn: 'awaiting', request: { requestId: 'r9', kind: 'question', tool: null, title: 'Which?', decisions: [], open: 1 } }), () => false)
    await vi.waitFor(() => expect(service.status().devices).toMatchObject([{ id: 'd1', push: false }]))
    expect(store.settings().subscriptions).toEqual({})
  })

  it('sends offline review only to opted-in paired receivers and deduplicates each delivery', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await vi.waitFor(() => expect(service.status().state).toBe('running'))
    const computer = decodePairingCode((await service.beginPairing()).uri)!.key
    const receiver = pushReceiver('https://push.example/review')
    const legacy = pushReceiver('https://push.example/legacy')
    const revoked = pushReceiver('https://push.example/revoked')
    for (const [id, subscription] of [['new', receiver.subscription], ['old', legacy.subscription], ['revoked', revoked.subscription]] as const) {
      store.add({ id, name: id, platform: 'android', publicKey: id, access: 'view', pairedAt: 1 })
      service.setPush(phone(id), { ...subscription, ...(id !== 'old' && { taskReviewPairedAt: 10 }) })
    }
    service.revoke('revoked')
    service.setPushUrl('https://ntfy.example/legacy')
    const taskId = '19e0a16e-0da5-493a-98fb-2ac779bf0a04'
    const first = { taskId, id: '21d98f36-e912-44ca-b990-bbac0f48895b' }
    const second = { taskId, id: '7504e048-33ca-4672-8c77-75ad298eec6c' }
    service.pushTaskReview(first)
    service.pushTaskReview(first)
    service.pushTaskReview(second)
    await vi.waitFor(() => expect(pushes).toHaveLength(2))
    expect(posts).toEqual([])
    expect(pushes.every((push) => push.endpoint === receiver.subscription.endpoint)).toBe(true)
    expect(pushes.map((push) => receiver.read(push.body))).toEqual(expect.arrayContaining([first, second].map((notice) => ({
      v: 3, c: computer, id: taskId, eventId: notice.id, pairedAt: 10
    }))))
  })

  it('encrypts a quota change once for the paired phone that requested it', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await vi.waitFor(() => expect(service.status().state).toBe('running'))
    const receiver = pushReceiver('https://push.example/quota')
    for (const id of ['new', 'legacy', 'revoked']) {
      store.add({ id, name: id, platform: 'android', publicKey: id, access: 'view', pairedAt: 1 })
      service.setPush(phone(id), { ...receiver.subscription, ...(id !== 'legacy' && { quotaPairedAt: 7 }) })
    }
    service.revoke('revoked')
    const alert = { id: '21d98f36-e912-44ca-b990-bbac0f48895b', target: { kind: 'agent', agent: 'codex', account: 'work' },
      subject: 'Codex · work', window: 'weekly', model: null, level: 'low', resetsAt: null } as const
    service.pushQuota(alert)
    service.pushQuota(alert)
    await vi.waitFor(() => expect(pushes).toHaveLength(1))
    expect(receiver.read(pushes[0]!.body)).toMatchObject({ v: 4, id: 'codex/work', eventId: alert.id, pairedAt: 7, en: 'Weekly · Quota low' })
  })

  it.each(['accepted', 'rejected', 'pending', 'replaced'] as const)('sends exit pushes with a %s v2 failure push', async (outcome) => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const computer = decodePairingCode((await service.beginPairing()).uri)!.key
    const receivers = new Map(['old', 'new', 'unknown', 'late', 'replacement'].map((id) => [id, pushReceiver('https://push.example/' + id)]))
    for (const [id, receiver] of receivers) {
      if (id === 'replacement') continue
      store.add({ id, name: 'Same phone', platform: 'android', publicKey: id, access: 'view', pairedAt: 1 })
      const failurePayloadVersion = id === 'new' ? 2 : id === 'unknown' ? 99 : undefined
      service.setPush(phone(id), { ...receiver.subscription, failurePayloadVersion })
    }
    store.add({ id: 'h', name: 'Harmony', platform: 'other', publicKey: 'h', access: 'view', pairedAt: 1 })
    service.setPush(phone('h'), { harmony: 'MAMzLg-harmony-token-1' })
    service.setPushUrl('https://ntfy.example/legacy')
    expect(store.settings().subscriptions).toMatchObject({ old: receivers.get('old')!.subscription, new: { failurePayloadVersion: 2 } })

    const lastTurn = { stageId: 's1', id: 'failed-turn', state: 'failed' as const }
    const conversationId = conversation(null).id
    const member = { id: '19e0a16e-0da5-493a-98fb-2ac779bf0a04', conversationId, kind: 'member' as const, reason: 'model-unavailable' as const }
    const turn = { id: createHash('sha256').update(JSON.stringify([lastTurn.stageId, lastTurn.id])).digest('hex'), conversationId, kind: 'turn' as const }
    service.conversationChanged(conversation({ turn: 'idle' }, { lastTurn }), () => false)
    service.pushWorkFailure(member)
    service.pushWorkFailure(member)
    await vi.waitFor(() => expect(pushes).toHaveLength(1))
    const rejected = vi.spyOn(console, 'error').mockImplementation(() => {})
    let respond: (status: number) => void = () => {}
    const response = new Promise<number>((resolve) => { respond = resolve })
    try {
      pushStatus = outcome === 'pending' ? response : outcome === 'rejected' ? 503 : 201
      service.pushWorkFailure(turn)
      service.pushWorkFailure(turn)
      await vi.waitFor(() => expect(pushes).toHaveLength(2))
      expect(pushes.every((push) => push.endpoint === receivers.get('new')!.subscription.endpoint)).toBe(true)
      expect(pushes.map((push) => receivers.get('new')!.read(push.body))).toEqual([
        { v: 2, c: computer, id: conversationId, eventId: member.id, kind: 'member', reason: 'model-unavailable' },
        { v: 2, c: computer, id: conversationId, eventId: turn.id, kind: 'turn' }
      ])
      if (outcome === 'rejected') await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith('[antumi-core] phone push failed: HTTP 503'))
      expect(posts).toEqual([])
      expect(harmony).toEqual([])

      const current = outcome === 'replaced' ? 'replacement' : 'new'
      service.setPush(phone('new'), { ...receivers.get(current)!.subscription, failurePayloadVersion: 2 })
      service.setPush(phone('late'), { ...receivers.get('late')!.subscription, failurePayloadVersion: 2 })
      pushStatus = 201
      service.conversationChanged(conversation(null, { sessionId: null, lastExit: { code: 1, at: 5 } }), () => false)
      await vi.waitFor(() => expect(pushes).toHaveLength(6))
      for (const id of ['old', 'unknown', 'late', current]) {
        const receiver = receivers.get(id)!
        expect(pushes.slice(2).filter((push) => push.endpoint === receiver.subscription.endpoint).map((push) => receiver.read(push.body))).toEqual([
          { v: 1, c: computer, id: conversationId, alert: 'crashed', title: 'Fix the export' }
        ])
      }
      if (outcome === 'pending') {
        expect(rejected).not.toHaveBeenCalled()
        respond(503)
        await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith('[antumi-core] phone push failed: HTTP 503'))
      }
    } finally {
      respond(201)
      rejected.mockRestore()
    }
    expect(posts.map((post) => post.body)).toEqual(['有会话的 Agent 意外退出了'])
    expect(harmony).toHaveLength(1)

    service.setPush(phone('new'), receivers.get('new')!.subscription)
    expect(store.settings().subscriptions.new).not.toHaveProperty('failurePayloadVersion')
    service.revoke('late')
    expect(store.settings().subscriptions.late).toBeUndefined()
  })

  it('pushes to a HarmonyOS phone through Huawei, worded, opening the conversation, until its token is gone', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    const computer = decodePairingCode((await service.beginPairing()).uri)!.key
    store.add({ id: 'd1', name: 'HarmonyOS phone', platform: 'other', publicKey: 'pk1', access: 'view', pairedAt: 1 })
    store.add({ id: 'd2', name: 'Pixel', platform: 'android', publicKey: 'pk2', access: 'view', pairedAt: 1 })
    service.setPush(phone('d1'), { harmony: 'MAMzLg-harmony-token-1' })
    const receiver = pushReceiver('https://ntfy.example/upAbc')
    service.setPush(phone('d2'), receiver.subscription)
    expect(service.status().devices).toMatchObject([{ id: 'd1', push: true }, { id: 'd2', push: true }])
    const waiting = conversation({ turn: 'awaiting', request: { requestId: 'r1', kind: 'approval', tool: 'Bash', title: 'rm -rf build', decisions: ['allow', 'deny'], open: 1 } })
    service.conversationChanged(conversation({ turn: 'running' }), () => false)
    service.conversationChanged(waiting, () => false)
    await vi.waitFor(() => expect(harmony).toHaveLength(1))
    await vi.waitFor(() => expect(pushes).toHaveLength(1))
    expect(harmony[0]!.token).toBe('MAMzLg-harmony-token-1')
    expect(harmony[0]!.notice).toMatchObject({ title: 'Fix the export', body: '在等你确认或回答' })
    expect(decodeChatLink(harmony[0]!.notice.open!)).toEqual({ computer, conversation: waiting.id })
    expect(JSON.stringify(harmony[0]!.notice)).not.toContain('rm -rf')
    // Huawei will never take this token again: it goes, the other phone's endpoint stays.
    harmonyAnswer = 'gone'
    service.conversationChanged(conversation({ turn: 'running' }), () => false)
    service.conversationChanged(conversation({ turn: 'idle' }), () => false)
    await vi.waitFor(() => expect(service.status().devices).toMatchObject([{ id: 'd1', push: false }, { id: 'd2', push: true }]))
    expect(Object.keys(store.settings().subscriptions)).toEqual(['d2'])
  })

  it('says in a HarmonyOS notice what the agent answered or asks, leaving secrets, paths and commands out', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    await service.beginPairing()
    store.add({ id: 'd1', name: 'HarmonyOS phone', platform: 'other', publicKey: 'pk1', access: 'view', pairedAt: 1 })
    service.setPush(phone('d1'), { harmony: 'MAMzLg-harmony-token-1' })
    service.setPushUrl('https://ntfy.sh/antumi-test')
    const id = conversation(null).id
    const ended = (turnId: string, extra: Partial<Conversation> = {}) =>
      conversation({ turn: 'idle' }, { lastTurn: { stageId: 's', id: turnId, state: 'completed' }, projectPaths: ['/w/shop'], ...extra })
    const bodies = () => harmony.map((each) => each.notice.body)
    service.conversationChanged(conversation({ turn: 'running' }, { lastTurn: null }), () => false)
    replies[`${id}/s/turn:1`] = `## 好了\n\n改了 **/w/shop/src/cart.ts** 和 ${os.homedir()}/notes.md，密钥 ghp_abcdefghijklmnopqrstuvwxyz0123 已换掉。\n\n\`\`\`ts\nconst x = 1\n\`\`\``
    service.conversationChanged(ended('turn:1'), () => false)
    await vi.waitFor(() => expect(harmony).toHaveLength(1))
    expect(bodies()[0]).toBe('好了 改了 shop/src/cart.ts 和 ~/notes.md，密钥 [已隐藏] 已换掉。')
    // A turn that said nothing, or one the computer cannot read back, is told of as before.
    service.conversationChanged(ended('turn:2'), () => false)
    await vi.waitFor(() => expect(harmony).toHaveLength(2))
    expect(bodies()[1]).toBe('本轮结束了')
    // A question is quoted; an approval's command is not.
    const question = { requestId: 'q1', kind: 'question' as const, tool: null, title: '先改 **哪个** 文件？', decisions: [], open: 1 }
    service.conversationChanged(conversation({ turn: 'awaiting', request: question }), () => false)
    await vi.waitFor(() => expect(harmony).toHaveLength(3))
    expect(bodies()[2]).toBe('等你回答：先改 哪个 文件？')
    service.conversationChanged(conversation({ turn: 'running' }), () => false)
    const approval = { requestId: 'a1', kind: 'approval' as const, tool: 'Bash', title: 'rm -rf build', decisions: ['allow' as const, 'deny' as const], open: 1 }
    service.conversationChanged(conversation({ turn: 'awaiting', request: approval }), () => false)
    await vi.waitFor(() => expect(harmony).toHaveLength(4))
    expect(bodies()[3]).toBe('在等你确认或回答')
    service.conversationChanged(conversation({ turn: 'running' }), () => false)
    replies[`${id}/s/turn:3`] = 'Done, all green.'
    service.conversationChanged(ended('turn:3', { chat: { turn: 'idle', request: { ...question, requestId: 'q2', async: true } } }), () => false)
    await vi.waitFor(() => expect(harmony).toHaveLength(5))
    expect(bodies()[4]).toBe('留了一个问题：先改 哪个 文件？')
    // ntfy's server may read what it carries: it still says only that something happened.
    expect(posts.map((post) => post.body)).toEqual(['有会话本轮结束了', '有会话本轮结束了', '有会话在等你确认或回答', '有会话在等你确认或回答', '有会话本轮结束，并留了一个问题'])
  })

  it('sets a HarmonyOS phone\'s app icon to how many conversations wait on the user', async () => {
    await service.start('ws://127.0.0.1:1/?token=t')
    await service.setEnabled(true)
    await new Promise((resolve) => setImmediate(resolve))
    await service.beginPairing()
    store.add({ id: 'd1', name: 'HarmonyOS phone', platform: 'other', publicKey: 'pk1', access: 'view', pairedAt: 1 })
    service.setPush(phone('d1'), { harmony: 'MAMzLg-harmony-token-1' })
    const ids = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555']
    const question = (requestId: string, async = false) => ({ requestId, kind: 'question' as const, tool: null, title: 'Which?', decisions: [], open: 1, ...(async ? { async: true } : {}) })
    // At start, every conversation is counted before the first of them is told of.
    service.seed([
      conversation({ turn: 'awaiting', request: question('q0') }),
      conversation({ turn: 'awaiting', request: question('q1') }, { id: ids[0]! }),
      conversation({ turn: 'idle', request: question('q2', true) }, { id: ids[1]! }),
      // A helper, an archived one and a chat platform's are on no phone's list.
      conversation({ turn: 'awaiting', request: question('q3') }, { id: ids[2]!, helperOf: ids[0]! }),
      conversation({ turn: 'awaiting', request: question('q4') }, { id: ids[3]!, archivedAt: 9 })
    ])
    // Each waiting one is told of at start, every notice with the same count.
    await vi.waitFor(() => expect(harmony.length).toBeGreaterThanOrEqual(2))
    const told = harmony.length
    expect(new Set(harmony.map((each) => each.notice.badge))).toEqual(new Set([3]))
    // One answered: the next notice counts what is left.
    service.conversationChanged(conversation({ turn: 'running' }), () => false)
    service.conversationChanged(conversation({ turn: 'idle' }, { lastTurn: { stageId: 's', id: 'turn:9', state: 'completed' } }), () => false)
    await vi.waitFor(() => expect(harmony).toHaveLength(told + 1))
    expect(harmony[told]!.notice.badge).toBe(2)
  })

  it('takes a HarmonyOS token only with a Huawei account to push with', () => {
    const plain = new MobileService(store, { dir: path.join(dir, 'mobile-plain'), connections: () => [], changed() {} })
    store.add({ id: 'd1', name: 'HarmonyOS phone', platform: 'other', publicKey: 'pk1', access: 'view', pairedAt: 1 })
    expect(plain.pushesToHarmony()).toBe(false)
    expect(service.pushesToHarmony()).toBe(true)
    expect(() => plain.setPush(phone('d1'), { harmony: 'MAMzLg-harmony-token-1' })).toThrow(/Huawei/)
    expect(store.settings().subscriptions).toEqual({})
    plain.stop()
  })

  it('forgets a revoked phone\'s endpoint', () => {
    store.add({ id: 'd1', name: 'Pixel', platform: 'android', publicKey: 'pk1', access: 'view', pairedAt: 1 })
    service.setPush(phone('d1'), pushReceiver('https://ntfy.example/upAbc').subscription)
    service.revoke('d1')
    expect(store.settings().subscriptions).toEqual({})
  })

  it('tells at start of what already waits', () => {
    service.setPushUrl('https://ntfy.sh/antumi-test')
    service.seed([conversation({ turn: 'awaiting', request: { requestId: 'r2', kind: 'question', tool: null, title: 'Which?', decisions: [], open: 1 } }), conversation({ turn: 'idle' }, { id: '22222222-2222-4222-8222-222222222222' })])
    expect(posts.map((post) => post.body)).toEqual(['有会话在等你确认或回答'])
  })
})
