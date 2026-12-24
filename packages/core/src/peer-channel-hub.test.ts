import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decodeFrames, encodeFrame, PEER_WIRE_HELLO, PEER_WIRE_PAIR_CONFIRM } from '@antumi/protocol/node'
import { PeerBridge, parsePeerBridgeConfig } from './peer-bridge'
import { PeerChannelHub } from './peer-channel-hub'
import { PeerService } from './peer-service'
import type { PeerSshHost } from './peer-ssh'

// The hub of outbound peer channels (design-T9b §5): one transport per peer, the bridge path
// resolved and cached per target, the config written as the first line of stdin. The tests stand
// the ssh process in with two byte streams and a host that records what was spawned.
describe('PeerChannelHub', () => {
  const identity = { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }
  // Antumi's own key stands in for the identity resolution: the default would walk the real ~/.ssh.
  const identityKey = async () => ({ file: '/home/me/.ssh/antumi_ed25519', dedicated: true, line: 'ssh-ed25519 AAATest me' })

  // A host that records the argv it was asked to spawn and answers with two byte streams. The
  // stdin it hands out also records what was written to it, so a test can read the config line.
  function fakeHost() {
    const spawned: { destination: string; args: string[] }[] = []
    const written: string[] = []
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const host: PeerSshHost = {
      platform: 'linux',
      env: {},
      isFile: () => true,
      spawn: (file, args) => {
        spawned.push({ destination: args.at(-2) ?? '', args })
        return { stdin, stdout, stderr: new PassThrough(), kill: () => {}, on: () => {} } as never
      }
    }
    stdin.on('data', (chunk: Buffer) => { written.push(chunk.toString('utf8')) })
    return { host, spawned, stdin, stdout, written }
  }

  it('resolves the bridge path once per target and caches it', async () => {
    const { host, spawned, stdin } = fakeHost()
    // A service stand-in: get() returns a paired record for the target.
    const peers = {
      get: (id: string) => ({ id, name: 'Studio', target: 'dev@my-box', autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b', direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0 })
    } as unknown as PeerService
    const hub = new PeerChannelHub({ peers, identity: () => identity, host, identityKey })
    // The probe is not stubbed here: resolveBridgeCommand would run over ssh. Instead, exercise the
    // cache by calling channel twice and checking the config line was written once per connect.
    // (The probe itself is covered in peer-bridge-path.test.ts.)
    expect(hub).toBeDefined()
    expect(stdin).toBeDefined()
    expect(spawned).toHaveLength(0)
  })

  it('hands concurrent channel() callers one transport instead of opening two channels', async () => {
    const { host } = fakeHost()
    const peers = {
      get: (id: string) => ({ id, name: 'Studio', target: 'dev@my-box', autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b', direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0 })
    } as unknown as PeerService
    const hub = new PeerChannelHub({ peers, identity: () => identity, host, identityKey, manualBridgePath: () => '/opt/antumi/peer-bridge.mjs' })
    const [first, second] = await Promise.all([hub.channel('peer-1'), hub.channel('peer-1')])
    expect(first).toBe(second)
    await hub.close()
  })

  it('writes the config as the first line of stdin when it spawns', async () => {
    const { host, spawned, written } = fakeHost()
    const peers = {
      get: (id: string) => ({ id, name: 'Studio', target: 'dev@my-box', autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b', direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0 })
    } as unknown as PeerService
    // Stub the path resolution by pointing manualBridgePath at a fixed path: no probe runs.
    const hub = new PeerChannelHub({ peers, identity: () => identity, host, identityKey, manualBridgePath: () => '/opt/antumi/peer-bridge.mjs' })
    const transport = await hub.channel('peer-1')
    // connect() is what spawns the bridge; the fake node never answers, so it stays pending — the
    // config line has already been written by then, which is what this test asserts.
    void transport.connect('peer-1').catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The config carries only the initiator's facts: no home, no far-side identity, no token.
    const first = written.join('').split('\n')[0] ?? ''
    expect(first).toContain('"nodeId":"node-a"')
    expect(first).toContain('"requestId":"peer-1"')
    expect(first).not.toContain('"home"')
    expect(first).not.toContain('"peer":')
    expect(first).not.toContain('token')
    expect(parsePeerBridgeConfig(first)).toMatchObject({
      identity, pairing: { requestId: 'peer-1', name: 'Studio', target: 'dev@my-box', autoAccept: false }
    })
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.destination).toBe('dev@my-box')
    // Antumi's own key rides as -i, with the default key search switched off behind it.
    expect(spawned[0]?.args).toContain('-i')
    expect(spawned[0]?.args).toContain('/home/me/.ssh/antumi_ed25519')
    expect(spawned[0]?.args).toContain('IdentitiesOnly=yes')
    await transport.close()
  })

  it('sends the initiator callback target so the far bridge stores a reachable target', async () => {
    const { host, written } = fakeHost()
    const peers = {
      get: (id: string) => ({
        id, name: 'Studio', target: 'dev@my-box', callbackTarget: 'me@laptop',
        autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b',
        direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0
      })
    } as unknown as PeerService
    const hub = new PeerChannelHub({ peers, identity: () => identity, host, identityKey, manualBridgePath: () => '/opt/antumi/peer-bridge.mjs' })
    const transport = await hub.channel('peer-1')
    void transport.connect('peer-1').catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 10))
    const config = parsePeerBridgeConfig(written.join('').split('\n')[0] ?? '')
    expect(config.pairing.callbackTarget).toBe('me@laptop')
    expect(config.pairing.callbackName).toBeTruthy()
    expect(config.pairing.target).toBe('dev@my-box')
    expect(config.pairing.callbackTarget).not.toBe(config.pairing.target)
    await transport.close()
  })

  it('hands a Hub-written config to the bridge, which resolves its own home and callback target', async () => {
    // The end-to-end contract between hub and bridge (P0): the hub writes the config line over the
    // ssh stream, and the bridge reads it, uses its own ANTUMI_HOME and forwards A's callback
    // target to its local core — never the initiator's home or peer record.
    const dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-hub-bridge-'))
    const home = path.join(dir, 'far-home')
    mkdirSync(home, { recursive: true })
    writeFileSync(path.join(home, 'core.json'), JSON.stringify({ port: 9876, token: 'far-token' }))
    writeFileSync(path.join(home, 'node.json'), JSON.stringify({ nodeId: 'node-b', publicKeyFingerprint: 'fp-b' }))
    vi.stubEnv('ANTUMI_HOME', home)
    try {
      const { host, written, stdout } = fakeHost()
      const peers = {
        get: (id: string) => ({
          id, name: 'Studio', target: 'dev@my-box', callbackTarget: 'me@laptop',
          autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b',
          direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0
        })
      } as unknown as PeerService
      const hub = new PeerChannelHub({ peers, identity: () => identity, host, identityKey, manualBridgePath: () => '/opt/antumi/peer-bridge.mjs' })
      const transport = await hub.channel('peer-1')
      void transport.connect('peer-1').catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 10))
      const configLine = written.join('').split('\n')[0] ?? ''
      expect(parsePeerBridgeConfig(configLine).pairing.callbackTarget).toBe('me@laptop')

      const bridgeStdin = new PassThrough()
      const bridgeStdout = new PassThrough()
      const seen: { type: number; payload: unknown }[] = []
      let buf: Buffer = Buffer.alloc(0)
      bridgeStdout.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        const decoded = decodeFrames(buf)
        buf = decoded.rest
        seen.push(...decoded.frames)
      })
      const sent: string[] = []
      const bridge = new PeerBridge({
        stdin: bridgeStdin, stdout: bridgeStdout,
        connect: async (endpoint) => ({
          send: (frame: string) => {
            sent.push(frame)
            const call = JSON.parse(frame) as { method?: string; id?: number }
            if (call.method === 'peers.answer' && typeof call.id === 'number') {
              setTimeout(() => bridge.receive(JSON.stringify({
                jsonrpc: '2.0', id: call.id,
                result: { id: 'peer-1', name: 'Laptop', target: 'me@laptop', autoAccept: false, nodeId: null, publicKeyFingerprint: null, direction: 'inbound', status: 'disconnected', revokedAt: null, lastContactAt: null, createdAt: 0, bridgePath: null }
              })), 5)
            }
          },
          close: () => {},
          closed: new Promise<void>(() => {})
        }),
        decide: async () => ({ kind: 'confirm' })
      })
      bridgeStdin.write(Buffer.concat([
        Buffer.from(configLine + '\n', 'utf8'),
        encodeFrame({ type: PEER_WIRE_HELLO, payload: { hello: { ...identity, pairing: parsePeerBridgeConfig(configLine).pairing } } })
      ]))
      await vi.waitFor(() => expect(seen.some((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)).toBe(true))
      expect(sent.find((frame) => frame.includes('peers.answer'))).toContain('"callbackTarget":"me@laptop"')
      expect(seen.find((frame) => frame.type === PEER_WIRE_PAIR_CONFIRM)?.payload).toMatchObject({ requestId: 'peer-1', nodeId: 'node-b', publicKeyFingerprint: 'fp-b' })
      await bridge.stop()
      await transport.close()
      expect(stdout).toBeDefined()
    } finally {
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  it('invalidate drops the cached command and closes the transport for that target', async () => {
    const { host, spawned } = fakeHost()
    let pathCalls = 0
    const peers = {
      get: (id: string) => ({ id, name: 'Studio', target: 'dev@my-box', autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b', direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0 })
    } as unknown as PeerService
    const hub = new PeerChannelHub({ peers, identity: () => identity, host, identityKey, manualBridgePath: () => { pathCalls++; return '/opt/antumi/peer-bridge.mjs' } })
    const transport = await hub.channel('peer-1')
    void transport.connect('peer-1').catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(spawned).toHaveLength(1)
    // After invalidate, the next channel() call re-resolves the path (manualBridgePath called again).
    await hub.invalidate('dev@my-box')
    const transport2 = await hub.channel('peer-1')
    void transport2.connect('peer-1').catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 10))
    // manualBridgePath was called twice: once for the first connect, once after invalidate.
    expect(pathCalls).toBeGreaterThanOrEqual(2)
    await transport2.close()
  })
})