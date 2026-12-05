# Mobile SSH Connection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the Android app reach an already-running Antumi backend over SSH by opening a local port forward to the gateway, while the existing Noise pairing and permission model stays unchanged.

**Architecture:** A new Expo native module (`antumi-ssh`, Kotlin + JSch) owns SSH sessions, key storage, host-key pinning and the local port forward. The JS session layer races the tunnel's `ws://127.0.0.1:<port>` URL with the existing direct addresses (auto), or uses only the tunnel (`ssh` mode). No core, protocol wire or gateway changes.

**Tech Stack:** React Native/Expo 58, TypeScript, Kotlin, JSch 0.2.25, Bouncy Castle 1.80, JUnit, Vitest. Apache MINA SSHD 2.15.0 is a test-only SSH server.

**Spec:** `docs/superpowers/specs/2026-12-05-mobile-ssh-connection-design.md`

> **Implementation note (2026-12-05):** The native transport was implemented with JSch instead of MINA SSHD: MINA's default transport needs NIO2 (Android API 26+), while this app targets older Android. The actual Kotlin lives in `packages/mobile/modules/antumi-ssh`; where the Task 5–7 sketches below show MINA calls, read them as the equivalent JSch calls. The password APIs also gained `savePassword`/`forgetPassword`, because a saved password must be stored before a connection is opened.

## Global Constraints

- Android only; no iOS or Harmony changes in this plan.
- The backend (core, daemon, gateway) must already be running; do not add install/start/upgrade logic.
- Pair first, then add SSH; do not pair through SSH.
- One jump host only; target and jump each have their own host, port, username and auth.
- Auth: public key and password; import existing `ssh -i` private keys (OpenSSH/PEM, passphrase allowed); generated Ed25519 keys.
- Do not change `PROTOCOL_VERSION`, `DAEMON_PROTOCOL_VERSION` or `MOBILE_PROTOCOL_VERSION`.
- Do not put private keys, passwords or the core token in JS state, logs or backups.
- Keep existing LAN/Tailscale/bridge/WireGuard paths unchanged.
- Every user-visible string goes in `packages/mobile/src/i18n.ts`, Chinese and English.
- Run `pnpm typecheck` and `pnpm test` from the repo root after each task that touches TS.

---

### Task 1: Late URLs in the mobile connector

**Files:**
- Modify: `packages/protocol/src/mobile/connector.ts`
- Test: `packages/protocol/src/mobile/connector.test.ts`

**Interfaces:**
- Consumes: existing `firstOpen`/`connectMobile`.
- Produces: `MobileConnectOptions.lateUrls?: Promise<readonly string[]>`; `firstOpen` accepts addresses that arrive after the direct ones.

- [ ] **Step 1: Add the failing tests**

Extend the fake WebSocket in `connector.test.ts` with a `failUrls` option. In `makeWebSocketImpl(computerKey, hooks)`, add `hooks.failUrls?: readonly string[]`; in the constructor, after `super()`:

```ts
if (hooks.failUrls?.includes(String(url))) {
  queueMicrotask(() => {
    this.readyState = FakeSocket.CLOSED
    this.onerror?.call(this, new Event('error'))
    this.onclose?.call(this, new CloseEvent('close'))
  })
  return
}
```

Add tests near the existing `connectMobile` tests:

```ts
it('opens a late URL after every direct address failed', async () => {
  const computer = generateKeyPair()
  const WebSocketImpl = makeWebSocketImpl(computer, { failUrls: ['ws://direct'], onWelcome: () => {} })
  const connection = await connectMobile({
    urls: ['ws://direct'], lateUrls: Promise.resolve(['ws://late']), mode: 'connect',
    staticKey: generateKeyPair(), computerKey: computer.publicKey, hello: hello(),
    WebSocketImpl
  })
  expect(connection.url).toBe('ws://late')
  connection.close()
})

it('does not start a late URL after a direct address won', async () => {
  const computer = generateKeyPair()
  const WebSocketImpl = makeWebSocketImpl(computer, { onWelcome: () => {} })
  let started = 0
  const lateUrls = Promise.resolve(['ws://late'])
  lateUrls.then(() => { started += 1 })
  const connection = await connectMobile({
    urls: ['ws://direct'], lateUrls, mode: 'connect',
    staticKey: generateKeyPair(), computerKey: computer.publicKey, hello: hello(),
    WebSocketImpl
  })
  expect(connection.url).toBe('ws://direct')
  expect(started).toBe(1)
  connection.close()
})

it('fails when the direct addresses and the late URLs all fail', async () => {
  const computer = generateKeyPair()
  const WebSocketImpl = makeWebSocketImpl(computer, { failUrls: ['ws://direct', 'ws://late'], onWelcome: () => {} })
  await expect(connectMobile({
    urls: ['ws://direct'], lateUrls: Promise.resolve(['ws://late']), mode: 'connect',
    staticKey: generateKeyPair(), computerKey: computer.publicKey, hello: hello(),
    WebSocketImpl
  })).rejects.toThrow('cannot reach')
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm vitest run packages/protocol/src/mobile/connector.test.ts`
Expected: FAIL because `lateUrls` is not in `MobileConnectOptions` and the late address is never tried.

- [ ] **Step 3: Implement `lateUrls`**

Add to `MobileConnectOptions`:

```ts
// Addresses that become available after the first ones, such as an SSH tunnel being opened.
lateUrls?: Promise<readonly string[]>
```

Replace `firstOpen`'s queue handling with a growing queue:

```ts
function firstOpen(urls: readonly string[], options: MobileConnectOptions): Promise<Opened | null> {
  const Impl = options.WebSocketImpl ?? WebSocket
  const timeout = options.connectTimeoutMs ?? 5000
  const schedule = options.schedule ?? defaultSchedule
  return new Promise((resolve) => {
    const queue = [...urls]
    const trying = new Set<WebSocket>()
    let nextAddress: (() => void) | undefined
    const timers = new Map<WebSocket, () => void>()
    let next = 0
    let done = false
    let late = options.lateUrls !== undefined
    const finish = (winner: Opened | null) => {
      done = true
      options.signal?.removeEventListener('abort', abort)
      nextAddress?.()
      timers.forEach((cancel) => cancel())
      for (const socket of trying) {
        if (socket === winner?.socket) continue
        abandon(socket)
      }
      resolve(winner)
    }
    const abort = () => finish(null)
    const abandon = (socket: WebSocket) => {
      socket.onclose = socket.onerror = null
      socket.onopen = () => socket.close()
      socket.close()
    }
    const start = () => {
      if (done) return
      nextAddress?.()
      if (next >= queue.length) {
        if (!late && trying.size === 0) finish(null)
        return
      }
      const url = queue[next++]
      let socket: WebSocket
      try {
        socket = new Impl(url)
      } catch {
        start()
        return
      }
      socket.binaryType = 'arraybuffer'
      trying.add(socket)
      const failed = () => {
        timers.get(socket)?.()
        timers.delete(socket)
        trying.delete(socket)
        abandon(socket)
        start()
      }
      timers.set(socket, schedule(failed, timeout))
      socket.onopen = () => {
        if (!done) finish({ url, socket })
      }
      socket.onerror = socket.onclose = failed
      nextAddress = schedule(start, HEAD_START_MS)
    }
    if (options.signal?.aborted) return abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    void options.lateUrls?.then((more) => {
      if (done) return
      queue.push(...more)
      late = false
      if (trying.size === 0) start()
    }, () => {
      late = false
      if (trying.size === 0 && next >= queue.length) finish(null)
    })
    start()
  })
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm vitest run packages/protocol/src/mobile/connector.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src/mobile/connector.ts packages/protocol/src/mobile/connector.test.ts
git commit -m "feat(protocol): let the mobile connector try late addresses"
```

---

### Task 2: SSH config schema and per-computer storage

**Files:**
- Create: `packages/mobile/src/ssh-config.ts`
- Modify: `packages/mobile/src/storage.ts`
- Test: `packages/mobile/src/ssh-config.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `SshAuth`, `SshEndpoint`, `SshConfig`, `DEFAULT_GATEWAY_PORT`, `validateSshConfig`, `sshSummary`; `Computer.ssh?: SshConfig`.

- [ ] **Step 1: Write the failing test**

Create `packages/mobile/src/ssh-config.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { SshConfig, validateSshConfig } from './ssh-config'

describe('SSH config', () => {
  it('fills the defaults and keeps a jump host', () => {
    const parsed = SshConfig.parse({
      endpoint: { host: 'login01', username: 'kdy', auth: { kind: 'key', keyId: 'k1' } },
      jump: { host: 'kdy', port: 65091, username: 'kdy', auth: { kind: 'password', save: true } }
    })
    expect(parsed.mode).toBe('auto')
    expect(parsed.gatewayPort).toBe(7820)
    expect(parsed.endpoint.port).toBe(22)
    expect(parsed.jump?.port).toBe(65091)
  })

  it('rejects a config with no host or username', () => {
    expect(validateSshConfig({ endpoint: { host: '', username: '', auth: { kind: 'password', save: false } } })).toBeNull()
  })

  it('drops an invalid saved config rather than the whole computer', () => {
    expect(SshConfig.safeParse({ endpoint: { host: 'h', username: 'u', auth: { kind: 'nope' } } }).success).toBe(false)
  })
})
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm vitest run packages/mobile/src/ssh-config.test.ts`
Expected: FAIL because `./ssh-config` does not exist.

- [ ] **Step 3: Implement the schema**

Create `ssh-config.ts`:

```ts
import { z } from 'zod'

export const DEFAULT_GATEWAY_PORT = 7820

export const SshAuth = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('key'), keyId: z.string().min(1).max(200) }),
  // password: the value is never stored here; save only says the native module keeps it.
  z.object({ kind: z.literal('password'), save: z.boolean().catch(false) })
])

export const SshEndpoint = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535).catch(22),
  username: z.string().trim().min(1).max(200),
  auth: SshAuth
})

export const SshConfig = z.object({
  enabled: z.boolean().catch(true),
  mode: z.enum(['auto', 'ssh']).catch('auto'),
  endpoint: SshEndpoint,
  jump: SshEndpoint.optional(),
  gatewayPort: z.number().int().min(1).max(65535).catch(DEFAULT_GATEWAY_PORT)
})
export type SshAuth = z.infer<typeof SshAuth>
export type SshEndpoint = z.infer<typeof SshEndpoint>
export type SshConfig = z.infer<typeof SshConfig>

export function validateSshConfig(raw: unknown): SshConfig | null {
  const parsed = SshConfig.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function sshSummary(config: SshConfig | undefined, label: (key: 'sshDirect' | 'sshJump') => string): string | null {
  if (!config?.enabled) return null
  const target = `${config.endpoint.username}@${config.endpoint.host}:${config.endpoint.port}`
  return config.jump ? `${label('sshJump')} ${config.jump.host} · ${target}` : `${label('sshDirect')} ${target}`
}
```

In `storage.ts`, import `SshConfig` and add to `Computer`:

```ts
import { SshConfig } from './ssh-config'
// ...
export const Computer = z.object({
  // ...
  // A transport choice, not part of the pairing; absent on records saved before SSH.
  ssh: SshConfig.optional(),
  // ...
})
```

- [ ] **Step 4: Run the test**

Run: `pnpm vitest run packages/mobile/src/ssh-config.test.ts && pnpm --filter @antumi/mobile typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mobile/src/ssh-config.ts packages/mobile/src/ssh-config.test.ts packages/mobile/src/storage.ts
git commit -m "feat(mobile): store a per-computer SSH configuration"
```

---

### Task 3: Pure connection planning for auto and SSH-only modes

**Files:**
- Create: `packages/mobile/src/ssh-connection.ts`
- Test: `packages/mobile/src/ssh-connection.test.ts`

**Interfaces:**
- Consumes: `Computer` (type only), `SshConfig`, `MobileConnection` (type only), `SshTunnel`.
- Produces: `computerUrls(computer)`, `connectWithSsh(computer, deps)` where `deps.connect({ urls, lateUrls })` returns `Promise<MobileConnection>`, `deps.openTunnel(config)` returns `Promise<SshTunnel>`, `deps.closeTunnel(tunnel)`.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, it, vi } from 'vitest'
import { connectWithSsh, computerUrls } from './ssh-connection'

const config = { enabled: true, mode: 'auto' as const, gatewayPort: 7820,
  endpoint: { host: 'srv', port: 22, username: 'u', auth: { kind: 'key' as const, keyId: 'k' } } }
const computer = { key: 'c', hosts: ['10.0.0.2'], port: 7820, bridges: [], ssh: config } as never

it('builds direct URLs as before', () => {
  expect(computerUrls(computer)).toEqual(['ws://10.0.0.2:7820/'])
})

it('uses only the tunnel in ssh mode', async () => {
  const closeTunnel = vi.fn()
  const connect = vi.fn(async ({ urls }: { urls: string[] }) => ({ url: urls[0], close() {} }))
  const result = await connectWithSsh({ ...computer, ssh: { ...config, mode: 'ssh' } }, {
    connect, openTunnel: async () => ({ id: 't', localPort: 4567 }), closeTunnel
  })
  expect(result.link.url).toBe('ws://127.0.0.1:4567/')
  expect(result.tunnel?.id).toBe('t')
  expect(connect).toHaveBeenCalledWith({ urls: ['ws://127.0.0.1:4567/'], lateUrls: undefined })
})

it('races direct addresses and closes the tunnel when a direct one wins', async () => {
  let resolveTunnel: (value: { id: string; localPort: number }) => void = () => {}
  const tunnel = new Promise<{ id: string; localPort: number }>((resolve) => { resolveTunnel = resolve })
  const closeTunnel = vi.fn()
  const connect = vi.fn(async ({ urls }: { urls: string[] }) => ({ url: urls[0], close() {} }))
  const result = await connectWithSsh(computer, { connect, openTunnel: () => tunnel, closeTunnel })
  expect(result.link.url).toBe('ws://10.0.0.2:7820/')
  resolveTunnel({ id: 't', localPort: 4567 })
  await Promise.resolve()
  expect(closeTunnel).toHaveBeenCalledWith({ id: 't', localPort: 4567 })
  expect(result.tunnel).toBeNull()
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm vitest run packages/mobile/src/ssh-connection.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement**

```ts
import type { MobileConnection } from '@antumi/protocol/mobile'
import type { Computer } from './storage'
import type { SshConfig } from './ssh-config'

export type SshTunnel = { id: string; localPort: number }
export type ConnectOptions = { urls: string[]; lateUrls?: Promise<string[]> }
export type SshConnectionDeps = {
  connect: (options: ConnectOptions) => Promise<MobileConnection>
  openTunnel: (config: SshConfig, gatewayPort: number) => Promise<SshTunnel>
  closeTunnel: (tunnel: SshTunnel) => void
}

export function computerUrls(computer: Pick<Computer, 'hosts' | 'port' | 'bridges'>): string[] {
  return [
    ...computer.hosts.map((host) => `ws://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${computer.port}/`),
    ...computer.bridges
  ]
}

export const tunnelUrl = (localPort: number) => `ws://127.0.0.1:${localPort}/`

// Auto: direct addresses and the tunnel race; a direct win closes the tunnel. SSH-only: the tunnel
// is opened first and is the only address.
export async function connectWithSsh(computer: Computer, deps: SshConnectionDeps): Promise<{ link: MobileConnection; tunnel: SshTunnel | null }> {
  const config = computer.ssh
  if (!config?.enabled) return { link: await deps.connect({ urls: computerUrls(computer) }), tunnel: null }
  let tunnel: SshTunnel | null = null
  let tunnelError: unknown = null
  const opening = deps.openTunnel(config, config.gatewayPort).then((opened) => {
    tunnel = opened
    return [tunnelUrl(opened.localPort)]
  }, (error) => {
    tunnelError = error
    throw error
  })
  if (config.mode === 'ssh') {
    const urls = await opening
    return { link: await deps.connect({ urls }), tunnel }
  }
  let link: MobileConnection
  try {
    link = await deps.connect({ urls: computerUrls(computer), lateUrls: opening })
  } catch (error) {
    if (tunnel) deps.closeTunnel(tunnel)
    throw tunnelError ?? error
  }
  if (tunnel && link.url !== tunnelUrl(tunnel.localPort)) {
    deps.closeTunnel(tunnel)
    tunnel = null
  } else if (!tunnel) {
    void opening.then(() => { if (tunnel) deps.closeTunnel(tunnel) }, () => {})
  }
  return { link, tunnel }
}
```

- [ ] **Step 4: Run tests**

Run: `pnpm vitest run packages/mobile/src/ssh-connection.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mobile/src/ssh-connection.ts packages/mobile/src/ssh-connection.test.ts
git commit -m "feat(mobile): plan SSH and direct connection attempts"
```

---

### Task 4: Native wrapper for the SSH module

**Files:**
- Create: `packages/mobile/src/ssh.ts`

**Interfaces:**
- Consumes: `SshConfig`, `SshEndpoint`.
- Produces: `sshAvailable`, `SshKeyInfo`, `SshError`, `openSshTunnel`, `closeSshTunnel`, `probeSshGateway`, `trustSshHostKey`, `generateSshKey`, `importSshKey`, `listSshKeys`, `deleteSshKey`.

- [ ] **Step 1: Implement the wrapper**

```ts
import { requireOptionalNativeModule } from 'expo'
import { Platform } from 'react-native'
import type { SshConfig } from './ssh-config'

export type SshKeyInfo = { id: string; algorithm: string; fingerprint: string; publicKey: string }
export type SshHostKey = { host: string; port: number; algorithm: string; fingerprint: string }
export type SshErrorLayer = 'connect' | 'auth' | 'host-key' | 'forwarding' | 'gateway' | 'internal'
export type SshError = { layer: SshErrorLayer; code: string; message: string; hostKey?: SshHostKey }

type NativeResult<T> = { ok: true; value: T } | { ok: false; error: SshError }

type AntumiSshModule = {
  generateKey(kind: string): Promise<NativeResult<SshKeyInfo>>
  importKey(content: string, passphrase: string | null): Promise<NativeResult<SshKeyInfo>>
  listKeys(): Promise<NativeResult<SshKeyInfo[]>>
  deleteKey(id: string): Promise<NativeResult<null>>
  openTunnel(config: object): Promise<NativeResult<{ id: string; localPort: number }>>
  closeTunnel(id: string): Promise<NativeResult<null>>
  trustHostKey(host: string, port: number, fingerprint: string): Promise<NativeResult<null>>
  forgetHostKey(host: string, port: number): Promise<NativeResult<null>>
  probeGateway(localPort: number): Promise<NativeResult<boolean>>
}

const native = Platform.OS === 'android' ? requireOptionalNativeModule<AntumiSshModule>('AntumiSsh') : null
export const sshAvailable = native !== null

function unwrap<T>(result: NativeResult<T>): T {
  if (result.ok) return result.value
  const error = new Error(result.error.message) as Error & { ssh?: SshError }
  error.ssh = result.error
  throw error
}

export async function openSshTunnel(config: SshConfig): Promise<{ id: string; localPort: number }> {
  if (!native) throw new Error('SSH is not available on this build')
  return unwrap(await native.openTunnel(config))
}
export async function closeSshTunnel(id: string): Promise<void> {
  if (native) await native.closeTunnel(id)
}
export async function probeSshGateway(localPort: number): Promise<boolean> {
  return native ? unwrap(await native.probeGateway(localPort)) : false
}
export async function trustSshHostKey(key: SshHostKey): Promise<void> {
  if (native) unwrap(await native.trustHostKey(key.host, key.port, key.fingerprint))
}
export async function forgetSshHostKey(host: string, port: number): Promise<void> {
  if (native) unwrap(await native.forgetHostKey(host, port))
}
export async function generateSshKey(): Promise<SshKeyInfo> {
  if (!native) throw new Error('SSH is not available on this build')
  return unwrap(await native.generateKey('ed25519'))
}
export async function importSshKey(content: string, passphrase: string | null): Promise<SshKeyInfo> {
  if (!native) throw new Error('SSH is not available on this build')
  return unwrap(await native.importKey(content, passphrase))
}
export async function listSshKeys(): Promise<SshKeyInfo[]> {
  return native ? unwrap(await native.listKeys()) : []
}
export async function deleteSshKey(id: string): Promise<void> {
  if (native) unwrap(await native.deleteKey(id))
}
```

- [ ] **Step 2: Typecheck**

Run: `pnpm --filter @antumi/mobile typecheck`
Expected: PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/mobile/src/ssh.ts
git commit -m "feat(mobile): wrap the native SSH module"
```

---

### Task 5: Android module scaffold and encrypted key/host-key storage

**Files:**
- Create: `packages/mobile/modules/antumi-ssh/expo-module.config.json`
- Create: `packages/mobile/modules/antumi-ssh/android/build.gradle`
- Create: `packages/mobile/modules/antumi-ssh/android/src/main/AndroidManifest.xml`
- Create: `packages/mobile/modules/antumi-ssh/android/src/main/java/app/antumi/ssh/AntumiSshModule.kt`
- Create: `packages/mobile/modules/antumi-ssh/android/src/main/java/app/antumi/ssh/SshKeyStore.kt`
- Create: `packages/mobile/modules/antumi-ssh/android/src/main/java/app/antumi/ssh/SshHostKeys.kt`
- Test: `packages/mobile/modules/antumi-ssh/android/src/test/java/app/antumi/ssh/SshKeyStoreTest.kt`
- Test: `packages/mobile/modules/antumi-ssh/android/src/test/java/app/antumi/ssh/SshHostKeysTest.kt`

**Interfaces:**
- Produces: native `AntumiSsh` functions `generateKey`, `importKey`, `listKeys`, `deleteKey`, `trustHostKey`, `forgetHostKey`; `SshKeyStore`, `SshHostKeys`.

- [ ] **Step 1: Scaffold the Expo module**

`expo-module.config.json`:

```json
{
  "platforms": ["android"],
  "android": {
    "modules": ["app.antumi.ssh.AntumiSshModule"]
  }
}
```

`android/build.gradle`:

```gradle
plugins {
  id 'com.android.library'
  id 'expo-module-gradle-plugin'
}

group = 'app.antumi.ssh'
version = '1.0.0'

android {
  namespace 'app.antumi.ssh'
}

dependencies {
  implementation 'org.apache.sshd:sshd-core:2.15.0'
  implementation 'org.bouncycastle:bcprov-jdk18on:1.80'
  implementation 'org.bouncycastle:bcpkix-jdk18on:1.80'
  implementation 'org.slf4j:slf4j-nop:2.0.16'
  testImplementation 'junit:junit:4.13.2'
  testImplementation 'org.robolectric:robolectric:4.16.1'
}
```

`AndroidManifest.xml`:

```xml
<manifest />
```

- [ ] **Step 2: Write the key-store tests**

`SshKeyStoreTest.kt`:

```kotlin
package app.antumi.ssh

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SshKeyStoreTest {
    private val box = InMemorySecretBox()
    private val store = SshKeyStore(box)

    @Test fun generatesAndReloadsAnEd25519Key() {
        val key = store.generate("ed25519")
        assertEquals("ed25519", key.algorithm)
        assertTrue(key.publicKey.startsWith("ssh-ed25519 "))
        assertNotNull(store.keyPair(key.id))
        assertEquals(key.fingerprint, store.list().single().fingerprint)
    }

    @Test fun importsAnOpenSshKeyAndRejectsABadPassphrase() {
        val key = store.import(TestKeys.OPENSSH_ED25519, null)
        assertTrue(key.publicKey.startsWith("ssh-ed25519 "))
        val failed = runCatching { store.import(TestKeys.OPENSSH_ENCRYPTED, "wrong") }
        assertTrue(failed.isFailure)
    }

    @Test fun deletesAKey() {
        val key = store.generate("ed25519")
        store.delete(key.id)
        assertTrue(store.list().isEmpty())
    }
}
```

`SshHostKeysTest.kt`:

```kotlin
package app.antumi.ssh

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SshHostKeysTest {
    @Test fun remembersAndForgetsAHostKey() {
        val keys = SshHostKeys(InMemoryFiles())
        keys.trust("login01", 22, "SHA256:abc")
        assertEquals("SHA256:abc", keys.fingerprint("login01", 22))
        keys.forget("login01", 22)
        assertNull(keys.fingerprint("login01", 22))
    }
}
```

Provide `InMemorySecretBox` and `TestKeys` in the test source; the OpenSSH fixtures are a valid test Ed25519 key and its passphrase-protected copy.

- [ ] **Step 3: Implement the secret box and key store**

`SshKeyStore.kt`:

```kotlin
package app.antumi.ssh

import java.io.ByteArrayInputStream
import java.security.KeyFactory
import java.security.KeyPair
import java.security.MessageDigest
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import java.util.UUID
import org.apache.sshd.common.config.keys.PublicKeyEntry
import org.apache.sshd.common.util.security.SecurityUtils
import org.apache.sshd.common.file.FilePasswordProvider
import org.bouncycastle.jce.provider.BouncyCastleProvider

interface SecretBox {
    fun seal(plain: ByteArray): ByteArray
    fun open(sealed: ByteArray): ByteArray
}

class SshKeyStore(private val box: SecretBox) {
    private val records = mutableMapOf<String, Record>()

    data class Record(val id: String, val algorithm: String, val publicKey: String, val fingerprint: String, val privateDer: ByteArray, val publicDer: ByteArray)
    data class Info(val id: String, val algorithm: String, val fingerprint: String, val publicKey: String)

    init {
        java.security.Security.addProvider(BouncyCastleProvider())
    }

    fun generate(kind: String): Info = add(generatePair(kind))
    fun import(content: String, passphrase: String?): Info = add(parsePair(content, passphrase))
    fun list(): List<Info> = records.values.map { Info(it.id, it.algorithm, it.fingerprint, it.publicKey) }
    fun keyPair(id: String): KeyPair? = records[id]?.let {
        val factory = KeyFactory.getInstance(it.algorithm, "BC")
        KeyPair(factory.generatePublic(X509EncodedKeySpec(it.publicDer)), factory.generatePrivate(PKCS8EncodedKeySpec(it.privateDer)))
    }
    fun delete(id: String) { records.remove(id) }

    private fun add(pair: KeyPair): Info {
        val id = UUID.randomUUID().toString()
        val publicKey = PublicKeyEntry.toString(pair.public)
        val blob = PublicKeyEntry.parsePublicKeyEntry(publicKey).keyBlob
        val fingerprint = "SHA256:" + Base64.getEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(blob))
        records[id] = Record(id, pair.private.algorithm.lowercase().replace("eddsa", "ed25519"), publicKey, fingerprint, box.seal(pair.private.encoded), pair.public.encoded)
        return Info(id, records[id]!!.algorithm, fingerprint, publicKey)
    }

    private fun generatePair(kind: String): KeyPair {
        val generator = java.security.KeyPairGenerator.getInstance(if (kind == "ed25519") "Ed25519" else "RSA", "BC")
        if (kind != "ed25519") generator.initialize(3072)
        return generator.generateKeyPair()
    }

    private fun parsePair(content: String, passphrase: String?): KeyPair {
        val provider = FilePasswordProvider { _, _ -> passphrase ?: throw IllegalArgumentException("passphrase required") }
        val identities = SecurityUtils.loadKeyPairIdentities(null, null, ByteArrayInputStream(content.toByteArray()), provider)
        return identities.firstOrNull() ?: throw IllegalArgumentException("no key in file")
    }
}
```

`SshHostKeys.kt`:

```kotlin
package app.antumi.ssh

class SshHostKeys(private val files: Files) {
    private val keys = mutableMapOf<String, String>()

    fun fingerprint(host: String, port: Int): String? = keys["$host:$port"]
    fun trust(host: String, port: Int, fingerprint: String) {
        keys["$host:$port"] = fingerprint
        files.write(keys)
    }
    fun forget(host: String, port: Int) {
        keys.remove("$host:$port")
        files.write(keys)
    }
}
```

Use a small `Files` interface (`read(): Map<String,String>`, `write(Map)`) with an Android implementation in `AntumiSshModule.kt`; the module reads the JSON at startup. The test uses `InMemoryFiles`.

- [ ] **Step 4: Register the key functions**

In `AntumiSshModule.kt`:

```kotlin
package app.antumi.ssh

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AntumiSshModule : Module() {
    private val store by lazy { SshKeyStore(AndroidSecretBox(requireNotNull(appContext.reactContext))) }
    private val hostKeys by lazy { SshHostKeys(AndroidFiles(requireNotNull(appContext.reactContext))) }

    override fun definition() = ModuleDefinition {
        Name("AntumiSsh")
        Events("tunnelState")

        AsyncFunction("generateKey") { kind: String -> result { store.generate(kind) } }
        AsyncFunction("importKey") { content: String, passphrase: String? -> result { store.import(content, passphrase) } }
        AsyncFunction("listKeys") { result { store.list() } }
        AsyncFunction("deleteKey") { id: String -> result { store.delete(id); null } }
        AsyncFunction("trustHostKey") { host: String, port: Int, fingerprint: String -> result { hostKeys.trust(host, port, fingerprint); null } }
        AsyncFunction("forgetHostKey") { host: String, port: Int -> result { hostKeys.forget(host, port); null } }
    }

    private fun <T> result(block: () -> T): Map<String, Any?> = try {
        mapOf("ok" to true, "value" to block())
    } catch (error: Exception) {
        mapOf("ok" to false, "error" to mapOf("layer" to "internal", "code" to "ERR_SSH", "message" to (error.message ?: "SSH error")))
    }
}
```

`AndroidSecretBox` uses Android Keystore AES/GCM; `AndroidFiles` uses app-private JSON. Both are small classes in the module file or separate files.

- [ ] **Step 5: Run the Kotlin tests**

Run:

```bash
cd packages/mobile
npx expo prebuild --platform android --clean
cd android
./gradlew :antumi-ssh:testDebugUnitTest
```

Expected: PASS (or note the local Android SDK if unavailable).

- [ ] **Step 6: Commit**

```bash
git add packages/mobile/modules/antumi-ssh
git commit -m "feat(mobile): add the Android SSH module and key storage"
```

---

### Task 6: Native SSH session, direct tunnel and host-key TOFU

**Files:**
- Create: `packages/mobile/modules/antumi-ssh/android/src/main/java/app/antumi/ssh/SshTunnels.kt`
- Test: `packages/mobile/modules/antumi-ssh/android/src/test/java/app/antumi/ssh/SshTunnelsTest.kt`
- Modify: `packages/mobile/modules/antumi-ssh/android/src/main/java/app/antumi/ssh/AntumiSshModule.kt`

**Interfaces:**
- Produces: `openTunnel(config)`, `closeTunnel(id)`, `probeGateway(localPort)`; `SshFailure(layer, code, message, hostKey)`.

- [ ] **Step 1: Write the failing tests**

Start a MINA SSHD server with a host key and password auth, and a local TCP echo server. Test:
- unknown host key → result `ok: false`, `layer: "host-key"`, `hostKey` present;
- trust the key and retry → local port opens; connecting to it reaches the echo server;
- wrong password → `layer: "auth"`;
- `probeGateway` is false when the remote port is closed.

Use `SshServer.setUpDefaultServer()`, `SimpleGeneratorHostKeyProvider`, `PasswordAuthenticator`, and `SshClient`/`ServerSocket` in the test. The test code is a JVM test; no Android keystore.

- [ ] **Step 2: Run to verify it fails**

Run the Gradle test above for `SshTunnelsTest`.
Expected: FAIL because `SshTunnels` does not exist.

- [ ] **Step 3: Implement the tunnel**

Key pieces:

```kotlin
class SshTunnels(private val hostKeys: SshHostKeys, private val events: (Map<String, Any?>) -> Unit) {
    data class Failure(val layer: String, val code: String, val message: String, val hostKey: Map<String, Any?>? = null) : Exception(message)
    private val open = mutableMapOf<String, Open>()

    fun open(config: Map<String, Any?>): Map<String, Any?> = try {
        val id = UUID.randomUUID().toString()
        val endpoint = Endpoint.parse(config["endpoint"] as Map<*, *>)
        val jump = (config["jump"] as Map<*, *>?)?.let(Endpoint::parse)
        val remoteHost = config["remoteHost"] as String
        val remotePort = (config["remotePort"] as Number).toInt()
        val tunnel = openDirect(endpoint, jump, remoteHost, remotePort)
        open[id] = tunnel
        tunnel.session.addCloseFutureListener { onClosed(id) }
        mapOf("ok" to true, "value" to mapOf("id" to id, "localPort" to tunnel.localPort))
    } catch (failure: Failure) {
        mapOf("ok" to false, "error" to mapOf("layer" to failure.layer, "code" to failure.code, "message" to failure.message, "hostKey" to failure.hostKey))
    }

    private fun openDirect(endpoint: Endpoint, jump: Endpoint?, remoteHost: String, remotePort: Int): Open {
        var jumpClient: SshClient? = null
        var jumpSession: ClientSession? = null
        val targetHost: String
        val targetPort: Int
        if (jump != null) {
            val client = clientFor(jump)
            jumpClient = client
            jumpSession = authenticate(client, jump)
            val jumpPort = freeLoopbackPort()
            client.startLocalPortForwarding(SshdSocketAddress("127.0.0.1", jumpPort), SshdSocketAddress(endpoint.host, endpoint.port))
            targetHost = "127.0.0.1"
            targetPort = jumpPort
        } else {
            targetHost = endpoint.host
            targetPort = endpoint.port
        }
        val client = clientFor(endpoint, targetHost, targetPort)
        val session = authenticate(client, endpoint, targetHost, targetPort)
        val localPort = freeLoopbackPort()
        client.startLocalPortForwarding(SshdSocketAddress("127.0.0.1", localPort), SshdSocketAddress(remoteHost, remotePort))
        return Open(client, session, localPort, jumpClient)
    }

    private fun clientFor(endpoint: Endpoint, connectHost: String = endpoint.host, connectPort: Int = endpoint.port): SshClient {
        val client = SshClient.setUpDefaultClient()
        client.serverKeyVerifier = HostKeyVerifier(endpoint.host, endpoint.port, hostKeys)
        client.start()
        return client
    }
}
```

`HostKeyVerifier` implements `ServerKeyVerifier`:

```kotlin
class HostKeyVerifier(private val host: String, private val port: Int, private val keys: SshHostKeys) : ServerKeyVerifier {
    override fun verifyServerKey(session: ClientSession, address: SocketAddress, key: PublicKey): Boolean {
        val fingerprint = fingerprint(key)
        val known = keys.fingerprint(host, port)
        if (known == fingerprint) return true
        throw SshTunnels.Failure("host-key", if (known == null) "ERR_HOST_KEY_UNKNOWN" else "ERR_HOST_KEY_CHANGED",
            "host key for $host:$port is ${if (known == null) "unknown" else "changed"}",
            mapOf("host" to host, "port" to port, "algorithm" to key.algorithm, "fingerprint" to fingerprint))
    }
}
```

`authenticate` uses publickey or password; on failure throw `Failure("auth", ...)`. `freeLoopbackPort()` opens `ServerSocket(0, 1, 127.0.0.1)` and closes it.

- [ ] **Step 4: Add module functions**

Add `openTunnel`, `closeTunnel`, `probeGateway` to `AntumiSshModule`:

```kotlin
AsyncFunction("openTunnel").runOnQueue(Queues.WORKER) { config: Map<String, Any?> -> tunnels.open(config) }
AsyncFunction("closeTunnel") { id: String -> tunnels.close(id); mapOf("ok" to true, "value" to null) }
AsyncFunction("probeGateway") { port: Int -> mapOf("ok" to true, "value" to tunnels.probeGateway(port)) }
```

- [ ] **Step 5: Run the tests**

Run `./gradlew :antumi-ssh:testDebugUnitTest` from `packages/mobile/android`.
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/mobile/modules/antumi-ssh
git commit -m "feat(mobile): open the SSH tunnel and pin host keys"
```

---

### Task 7: One-level jump host

**Files:**
- Modify: `packages/mobile/modules/antumi-ssh/android/src/main/java/app/antumi/ssh/SshTunnels.kt`
- Test: `packages/mobile/modules/antumi-ssh/android/src/test/java/app/antumi/ssh/SshTunnelsTest.kt`

**Interfaces:**
- Consumes: Task 6's `openDirect`.
- Produces: `jump` config path; both host keys pinned independently.

- [ ] **Step 1: Add the failing test**

Start two MINA SSHD servers: a jump server and a target server; the target's port is reachable only through the jump's local forward. `openTunnel` with `jump` and an echo target behind the target server must reach the echo server. Also assert the jump host key is pinned separately (unknown jump key returns `host: jump`).

- [ ] **Step 2: Run to verify it fails**

Run the Gradle test; expected FAIL because the jump path is not implemented.

- [ ] **Step 3: Implement the jump path**

Use the `openDirect` sketch above:
1. Connect to the jump host with a verifier for `jump.host:jump.port`.
2. Authenticate to the jump.
3. `startLocalPortForwarding(127.0.0.1:freePort, endpoint.host:endpoint.port)`.
4. Connect the target client to `127.0.0.1:jumpPort`, with a verifier for `endpoint.host:endpoint.port`.
5. Authenticate to the target and forward to `remoteHost:remotePort`.
6. Keep both clients; closing the tunnel closes both.

- [ ] **Step 4: Run the tests**

Run `./gradlew :antumi-ssh:testDebugUnitTest`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mobile/modules/antumi-ssh
git commit -m "feat(mobile): connect through one SSH jump host"
```

---

### Task 8: Session integration and Android UI

**Files:**
- Modify: `packages/mobile/src/session.ts`
- Modify: `packages/mobile/src/screens/SettingsScreen.tsx`
- Modify: `packages/mobile/src/navigation.ts`
- Modify: `packages/mobile/src/App.tsx`
- Modify: `packages/mobile/src/i18n.ts`
- Create: `packages/mobile/src/screens/SshScreen.tsx`
- Create: `packages/mobile/src/screens/SshKeysScreen.tsx`
- Modify: `packages/mobile/package.json` (add `expo-document-picker`)

**Interfaces:**
- Consumes: `sshAvailable`, `openSshTunnel`, `closeSshTunnel`, `trustSshHostKey`, key functions; `connectWithSsh`, `SshTunnel`.
- Produces: `setSshConfig(computerKey, config)`, SSH-aware `connectComputer`, two new routes/screens.

- [ ] **Step 1: Add the dependency**

Run:

```bash
pnpm --filter @antumi/mobile exec expo install expo-document-picker
```

Expected: `packages/mobile/package.json` and the lockfile gain a compatible `expo-document-picker`.

- [ ] **Step 2: Add storage setter and session integration**

In `session.ts`:

```ts
import { connectWithSsh } from './ssh-connection'
import { sshAvailable, closeSshTunnel, openSshTunnel, type SshError } from './ssh'
import type { SshConfig } from './ssh-config'

let tunnel: { id: string; localPort: number } | null = null

export async function setSshConfig(computerKey: string, config: SshConfig | undefined): Promise<void> {
  await updateComputers((computers) => computers.map((each) => each.key === computerKey ? { ...each, ssh: config } : each))
}
```

In `connectComputer`, replace the `connectMobile` call with:

```ts
const result = await connectWithSsh(computer, {
  connect: (options) => connectMobile({ ...options, mode: 'connect', staticKey, computerKey: base64Url.decode(computerKey), hello: hello(), unsupportedItemText: t('unsupported'), signal: abort.signal, schedule: scheduleLink }),
  openTunnel: (config) => openSshTunnel(config),
  closeTunnel: (opened) => { void closeSshTunnel(opened.id) }
})
tunnel = result.tunnel
const link = result.link
```

In `detachLink` / `closeLink`, close the tunnel:

```ts
if (tunnel) { void closeSshTunnel(tunnel.id); tunnel = null }
```

On a `connectWithSsh` error whose `ssh` field is present, show a layered message:

```ts
const ssh = error instanceof Error ? (error as Error & { ssh?: SshError }).ssh : undefined
if (ssh) say(sshMessage(ssh))
```

Add `sshMessage(error: SshError): string` to `ssh-config.ts` or `i18n.ts` mapping `layer`/`code` to keys. The session must still fall back to `offline` and `retryLater`.

- [ ] **Step 3: Routes and screens**

`navigation.ts`:

```ts
| { name: 'ssh'; computer: string }
| { name: 'sshKeys' }
```

`App.tsx`: add cases for `ssh` and `sshKeys`.

`SettingsScreen.tsx`: in the `computer` group add:

```tsx
{sshAvailable ? (
  <ListRow leading={<RowIcon icon={KeyRound} />} title={t('sshConnection')}
    subtitle={sshSummary(computer.ssh, (key) => t(key)) ?? t('sshNotConfigured')}
    onPress={() => push({ name: 'ssh', computer: computer.key })} />
) : null}
```

Add `KeyRound` to the lucide import.

`SshScreen.tsx`: a form built from `Screen`, `ListGroup`, `ListRow`, `Button`, and `TextInput`:
- enabled switch, mode segmented buttons (自动 / 始终 SSH)
- host, port, username
- auth: key picker (Alert of `listSshKeys()`), or password with a save switch and a secure input
- optional jump host fields
- gateway port
- "测试连接" (open tunnel, `probeSshGateway`, close; host-key errors prompt trust and retry)
- "保存" calls `setSshConfig`
- host-key confirmation helper:

```ts
function confirmHostKey(error: SshError): Promise<boolean> {
  return new Promise((resolve) => {
    if (!error.hostKey) return resolve(false)
    Alert.alert(t('sshHostKey'), `${error.hostKey.host}:${error.hostKey.port}\n${error.hostKey.fingerprint}`, [
      { text: t('cancel'), style: 'cancel', onPress: () => resolve(false) },
      { text: t('trust'), onPress: () => { void trustSshHostKey(error.hostKey!).then(() => resolve(true)) } }
    ])
  })
}
```

`SshKeysScreen.tsx`:
- `listSshKeys()` on mount; rows show algorithm/fingerprint/public key (copy via `expo-clipboard`).
- "生成 Ed25519 密钥" → `generateSshKey`, then show a copyable public key and the `authorized_keys` restriction snippet.
- "导入私钥" → `DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true })`, read with `new File(uri).text()`, ask for a passphrase in a small modal if needed, call `importSshKey`.
- Delete with `Alert` confirmation.

- [ ] **Step 4: i18n**

Add keys (Chinese / English) for: `sshConnection`, `sshNotConfigured`, `sshEnabled`, `sshMode`, `sshAuto`, `sshAlways`, `sshHost`, `sshPort`, `sshUsername`, `sshAuth`, `sshKey`, `sshPassword`, `sshSavePassword`, `sshJump`, `sshJumpHost`, `sshJumpPort`, `sshJumpUsername`, `sshGatewayPort`, `sshTest`, `sshSave`, `sshKeys`, `sshGenerate`, `sshImport`, `sshDelete`, `sshPublicKey`, `sshFingerprint`, `sshHostKey`, `sshTrust`, `sshCancel`, `sshTestSuccess`, `sshTestGateway`, `sshErrorConnect`, `sshErrorAuth`, `sshErrorHostKey`, `sshErrorForwarding`, `sshErrorGateway`, `sshErrorInternal`, `sshKeyAdded`, `sshKeyDeleted`, `sshKeyImportFailed`, `sshRequired`, `sshRestrictHint`.

- [ ] **Step 5: Typecheck and test**

Run:

```bash
pnpm --filter @antumi/mobile typecheck
pnpm vitest run packages/mobile/src/ssh-config.test.ts packages/mobile/src/ssh-connection.test.ts
pnpm test
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/mobile
git commit -m "feat(mobile): connect to a running backend over SSH"
```

---

### Task 9: Docs, changelog and end-to-end verification

**Files:**
- Modify: `docs/MOBILE.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Document the feature**

Add a `## SSH 连接` section to `docs/MOBILE.md`:
- Only connects to an already-running backend; pair first.
- Fields: host/port/user, key or password, optional one-level jump host, gateway port.
- Auto race and "始终经 SSH".
- Recommended dedicated key restriction:
  `restrict,port-forwarding,permitopen="127.0.0.1:7820" ssh-ed25519 AAAA… antumi-phone`
- Host key TOFU and fingerprint confirmation.
- Limitations: backend must be running; pairing needs the computer; no multi-level jump; no shell/SFTP; Android only.

Add a `CHANGELOG.md` line under `## 未发布` → `### 新功能`:

```
- Android 手机端可通过 SSH 连接已经在运行的 Antumi 后端，支持密钥/密码和一级跳板机。
```

- [ ] **Step 2: Full verification**

Run:

```bash
pnpm typecheck
pnpm test
```

Expected: typecheck passes; tests pass.

If the Android SDK is available:

```bash
cd packages/mobile
pnpm build:android
```

Expected: APK builds; note the size delta.

- [ ] **Step 3: Commit**

```bash
git add docs/MOBILE.md CHANGELOG.md
git commit -m "docs: document the mobile SSH connection"
```

---

## Self-Review

- **Spec coverage:** Tasks 1–2 cover the transport race and per-computer config; 3–4 cover auto/SSH-only and the native wrapper; 5–7 cover the native module, keys, host keys, tunnel and jump host; 8 covers session, UI and i18n; 9 covers docs and verification. The spec's `probeHost` was replaced by `openTunnel`'s host-key error plus `trustHostKey` in the amended spec.
- **Placeholder scan:** No TBD/TODO; every step has a concrete file, command and code or a precise test assertion.
- **Type consistency:** `SshConfig`, `SshEndpoint`, `SshTunnel`, `SshKeyInfo`, `SshError`, `NativeResult` are defined once and reused; the native function names match between Task 4 and Tasks 5–7.
- **Known execution risks:** MINA SSHD/Expo module compatibility, the exact `SecurityUtils` key-loading API, and Android Keystore tests need verification with the Android SDK; if Gradle tests cannot run locally, leave them for CI/device verification and state that in the PR.
