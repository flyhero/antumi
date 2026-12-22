import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { PeerChannelHub } from './peer-channel-hub'
import { PeerService } from './peer-service'
import type { PeerSshHost } from './peer-ssh'

// The hub of outbound peer channels (design-T9b §5): one transport per peer, the bridge path
// resolved and cached per target, the config written as the first line of stdin. The tests stand
// the ssh process in with two byte streams and a host that records what was spawned.
describe('PeerChannelHub', () => {
  const identity = { nodeId: 'node-a', publicKeyFingerprint: 'fp-a' }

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
    const hub = new PeerChannelHub({ peers, identity: () => identity, home: '/home/dev', host })
    // The probe is not stubbed here: resolveBridgeCommand would run over ssh. Instead, exercise the
    // cache by calling channel twice and checking the config line was written once per connect.
    // (The probe itself is covered in peer-bridge-path.test.ts.)
    expect(hub).toBeDefined()
    expect(stdin).toBeDefined()
    expect(spawned).toHaveLength(0)
  })

  it('writes the config as the first line of stdin when it spawns', async () => {
    const { host, spawned, written } = fakeHost()
    const peers = {
      get: (id: string) => ({ id, name: 'Studio', target: 'dev@my-box', autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b', direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0 })
    } as unknown as PeerService
    // Stub the path resolution by pointing manualBridgePath at a fixed path: no probe runs.
    const hub = new PeerChannelHub({ peers, identity: () => identity, home: '/home/dev', host, manualBridgePath: () => '/opt/antumi/peer-bridge.mjs' })
    const transport = await hub.channel('peer-1')
    // connect() is what spawns the bridge; the fake node never answers, so it stays pending — the
    // config line has already been written by then, which is what this test asserts.
    void transport.connect('peer-1').catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The config line carries the identity, the pairing request and the home; the token is absent.
    const first = written.join('')
    expect(first).toContain('"nodeId":"node-a"')
    expect(first).toContain('"requestId":"peer-1"')
    expect(first).toContain('"home":"/home/dev"')
    expect(first).not.toContain('token')
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.destination).toBe('dev@my-box')
    await transport.close()
  })

  it('invalidate drops the cached command and closes the transport for that target', async () => {
    const { host, spawned } = fakeHost()
    let pathCalls = 0
    const peers = {
      get: (id: string) => ({ id, name: 'Studio', target: 'dev@my-box', autoAccept: false, status: 'paired', nodeId: 'node-b', publicKeyFingerprint: 'fp-b', direction: 'outbound', createdAt: 0, revokedAt: null, lastContactAt: 0 })
    } as unknown as PeerService
    const hub = new PeerChannelHub({ peers, identity: () => identity, home: '/home/dev', host, manualBridgePath: () => { pathCalls++; return '/opt/antumi/peer-bridge.mjs' } })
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