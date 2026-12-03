import type { WorkFailureReason } from './work-failure'
import { z } from 'zod'

// The phone link (docs/MOBILE.md). What core, desktop and the phone share about devices and
// pairing lives here, with zod only; the transport (Noise, framing, the phone's connector) is the
// ./mobile subpath, so the desktop renderer never loads it.

// Between the phone and the gateway, apart from PROTOCOL_VERSION: a phone app lags behind the
// core it talks to, so this only changes for what an older phone cannot read.
export const MOBILE_PROTOCOL_VERSION = 1
export const MOBILE_DEFAULT_PORT = 7820

// view reads; operate drives conversations as the desktop does, widening permissions included.
export const MobileAccess = z.enum(['view', 'operate'])
export type MobileAccess = z.infer<typeof MobileAccess>

export const MobilePlatform = z.enum(['android', 'ios', 'web', 'other']).catch('other')
export type MobilePlatform = z.infer<typeof MobilePlatform>

export const MobileDevice = z.object({
  // Taken from the device's public key, never from what it says of itself.
  id: z.string(),
  name: z.string(),
  platform: MobilePlatform,
  access: MobileAccess,
  pairedAt: z.number(),
  lastSeenAt: z.number().nullable(),
  online: z.boolean(),
  // Whether the phone gave its own push endpoint. Absent from an older core.
  push: z.boolean().optional(),
  // This phone's own computer-offline notices, and whether the bridge pushes them; absent from an
  // older core.
  offlineAlerts: z.boolean().optional(),
  offlineRecovery: z.boolean().optional()
})
export type MobileDevice = z.infer<typeof MobileDevice>

// A pairing the desktop opened: its QR code until a phone completes the handshake, then the
// phone's name and the code both sides show, until the user answers.
export const MobilePairing = z.object({
  id: z.string(),
  uri: z.string(),
  expiresAt: z.number(),
  request: z.object({ name: z.string(), platform: MobilePlatform, code: z.string() }).nullable()
})
export type MobilePairing = z.infer<typeof MobilePairing>

export const MobileGatewayState = z.enum(['off', 'starting', 'running', 'failed'])
export type MobileGatewayState = z.infer<typeof MobileGatewayState>

// Antumi's own bridge on the user's server (docs/MOBILE.md): this computer keeps a connection open
// to it, and phones reach the computer through it with what the gateway already encrypts.
export const MobileBridgeState = z.enum(['off', 'connecting', 'connected', 'failed'])
export type MobileBridgeState = z.infer<typeof MobileBridgeState>
export const MobileBridge = z.object({
  // host:port, as the user gave it.
  address: z.string(),
  state: MobileBridgeState,
  error: z.string().nullable(),
  // The bridge accepts offline notices from an administrator-approved source, so a phone may hand
  // its notice over. Absent from an older bridge.
  notify: z.boolean().optional(),
  // Why the bridge cannot push, when it cannot: `no-tls` means the control link is not a verified
  // encrypted one (the operator must place a TLS proxy in front, or explicitly trust a local one),
  // `no-destination` means no outbound host was approved. Absent when there is nothing to explain.
  notifyReason: z.enum(['no-tls', 'no-destination']).optional(),
  // A changed notice setting is not yet with the bridge (it is not connected or still handshaking);
  // shown as pending.
  pending: z.boolean().optional()
})
export type MobileBridge = z.infer<typeof MobileBridge>

// Relaying through the user's own server over WireGuard (docs/MOBILE.md): core runs wireproxy, a
// WireGuard client without a network interface, and phones reach this computer at `address`.
export const MobileRelayState = z.enum(['off', 'downloading', 'waiting', 'connected', 'failed'])
export type MobileRelayState = z.infer<typeof MobileRelayState>
export const MobileRelay = z.object({
  server: z.string(),
  // The server's WireGuard port, UDP.
  port: z.number().int(),
  address: z.string(),
  state: MobileRelayState,
  // Why it failed: unsupported-platform, download-failed, or the program's own words.
  error: z.string().nullable(),
  // When this computer last completed a handshake with the server.
  handshakeAt: z.number().nullable(),
  // The server's bandwidth in Mbit/s, which the tunnel is shaped just under; null for none.
  bandwidth: z.number().nullable().optional()
})
export type MobileRelay = z.infer<typeof MobileRelay>

export const MobileStatus = z.object({
  enabled: z.boolean(),
  port: z.number().int(),
  state: MobileGatewayState,
  error: z.string().nullable(),
  // Where a phone can reach this computer: private addresses, then Tailscale's name if any, then
  // the user's own.
  addresses: z.array(z.string()),
  pairing: MobilePairing.nullable(),
  devices: z.array(MobileDevice),
  // An ntfy-style address the gateway posts short notices to; null for none.
  pushUrl: z.string().nullable(),
  // The folder operating phones may start conversations under; absent from an older core.
  projectRoot: z.string().nullable().optional(),
  // Addresses the user added, which a tunnel or their own server forwards to the port. Absent
  // from a core that predates them.
  extraHosts: z.array(z.string()).optional(),
  // The relay through the user's own server; null when not set up, absent from an older core.
  relay: MobileRelay.nullable().optional(),
  // The bridge, likewise.
  bridge: MobileBridge.nullable().optional()
})
export type MobileStatus = z.infer<typeof MobileStatus>

// Whether this phone wants a system notice when its computer stays unreachable, and one when it
// comes back. Kept on the device row in core so a bridge can push while the computer is offline.
//
// `state` is the explicit handoff, so the phone and the bridge never each infer that they may post:
// `local` is the phone's own notice, `arming` means the phone has taken itself out of the way and is
// waiting for the bridge to install the destination, and `owned` means the bridge is delivering.
// `relay` stays true only for `owned`; an older phone that does not read `state` therefore keeps
// its own notice while the handoff is still arming.
export const MobileOfflineRelayState = z.enum(['local', 'arming', 'owned'])
export type MobileOfflineRelayState = z.infer<typeof MobileOfflineRelayState>
export const MobileOfflineAlerts = z.object({
  enabled: z.boolean(),
  recovery: z.boolean(),
  // Whether the computer's bridge will push this notice instead of the phone's own link. Absent
  // from a core or bridge that cannot.
  relay: z.boolean().optional(),
  // The explicit handoff state; absent from a core that predates it.
  state: MobileOfflineRelayState.optional(),
  // Whether the bridge can push at all, even before this phone agrees to hand its notice over.
  available: z.boolean().optional(),
  // This phone's choice is not with the bridge yet (it is unreachable, or the handoff is still
  // arming). The phone shows it as waiting to sync rather than claiming it is done.
  pending: z.boolean().optional(),
  // Grows with every change to the handoff, so a phone can tell a newer answer from an older one.
  version: z.number().int().nonnegative().optional()
})
export type MobileOfflineAlerts = z.infer<typeof MobileOfflineAlerts>

export const MobilePort = z.number().int().min(1024).max(65535)
export const MobilePushUrl = z.string().trim().url().max(500).refine((url) => /^https?:\/\//i.test(url), 'http or https only')

// A phone's push endpoint from its UnifiedPush distributor, with the Web Push keys (RFC 8291,
// base64url) its pushes are encrypted to.
export const MobileWebPushSubscription = z.object({
  endpoint: MobilePushUrl,
  p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/),
  auth: z.string().regex(/^[A-Za-z0-9_-]{16,32}$/),
  failurePayloadVersion: z.number().int().optional().catch(undefined),
  // Echoed in task review notices so a tap is bound to this pairing.
  quotaPairedAt: z.number().int().nonnegative().optional(),
  taskReviewPairedAt: z.number().int().nonnegative().optional().catch(undefined)
})
export type MobileWebPushSubscription = z.infer<typeof MobileWebPushSubscription>
// A HarmonyOS phone's Push Kit token, which core pushes to through Huawei with the user's own
// service account (docs/MOBILE.md, 鸿蒙推送).
export const MobileHarmonyPushSubscription = z.object({ harmony: z.string().regex(/^[A-Za-z0-9._:+/=-]{16,512}$/) })
export const MobilePushSubscription = z.union([MobileWebPushSubscription, MobileHarmonyPushSubscription])
export type MobilePushSubscription = z.infer<typeof MobilePushSubscription>

// What an encrypted push carries, read by the phone's native code: which computer and
// conversation, what happened (a ConversationAlert), and the conversation's title.
export type MobilePushPayload = { v: 1; c: string; id: string; alert: string; title: string }
export type MobileFailurePush = { v: 2; c: string; id: string; eventId: string; kind: 'turn' | 'member'; reason?: WorkFailureReason }
export type MobileQuotaPush = { v: 4; c: string; id: string; eventId: string; pairedAt: number; title: string; zh: string; en: string }
export type MobileTaskReviewPush = { v: 3; c: string; id: string; eventId: string; pairedAt: number }

// A host the phone joins with the computer's port: a name or an IPv4 address, or an IPv6 one with
// at least two colons, so that `1.2.3.4:7820` or `host:7820` is not taken for one.
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i
const IPV6 = /^[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*$/i
export const MobileExtraHost = z.string().trim().refine((host) => HOST_NAME.test(host) || IPV6.test(host), 'a host name or an IP address, without a port')
export const MOBILE_EXTRA_HOSTS_MAX = 8

export const MOBILE_BRIDGE_DEFAULT_PORT = 7830
// A bridge's host, with its port when not the default. `wss://` names a TLS reverse proxy in front
// of the bridge; plain `ws://` is refused, as the bridge only trusts a confidential control link
// with a push address.
export const MobileBridgeAddress = z.string().trim().refine((address) => {
  const rest = address.replace(/^wss:\/\//i, '')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rest)) return false
  const match = /^(.+?)(?::(\d{1,5}))?$/.exec(rest)
  const host = match?.[1] ?? ''
  const port = match?.[2] === undefined ? MOBILE_BRIDGE_DEFAULT_PORT : Number(match[2])
  return MobileExtraHost.safeParse(host).success && !host.includes(':') && port >= 1 && port <= 65535
}, 'a host name or IPv4 address, with :port if not 7830; wss:// when a TLS proxy is in front')

export const MOBILE_RELAY_DEFAULT_PORT = 51820
export const MobileRelayServer = z.object({
  server: MobileExtraHost,
  port: z.number().int().min(1).max(65535),
  bandwidth: z.number().positive().max(100_000).nullable().optional()
})
// What only the desktop's setup shows, never sent with the status: both carry a private key.
export const MobileRelaySetup = z.object({
  // Pasted into a root shell on the server: installs WireGuard and the tunnel's two peers.
  serverScript: z.string(),
  // What the WireGuard app on the phone imports, as a QR code.
  phoneConfig: z.string()
})
export type MobileRelaySetup = z.infer<typeof MobileRelaySetup>

// What the QR code carries. psk is the one-time pairing secret; key the computer's public key,
// which the phone pins from then on. Binary fields are base64url.
export const MobilePairingCode = z.object({
  v: z.number().int(),
  name: z.string().max(200),
  key: z.string(),
  pairing: z.string(),
  psk: z.string(),
  port: z.number().int(),
  hosts: z.array(z.string()).max(16),
  // Full ws:// URLs through a bridge, tried beside the hosts. Absent from an older computer.
  bridges: z.array(z.string()).max(4).optional()
})
export type MobilePairingCode = z.infer<typeof MobilePairingCode>

const PAIR_PREFIX = 'antumi://pair?p='

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

export const base64Url = { encode: toBase64Url, decode: fromBase64Url }

export function encodePairingCode(code: MobilePairingCode): string {
  return PAIR_PREFIX + toBase64Url(new TextEncoder().encode(JSON.stringify(code)))
}

// null for anything that is not a pairing code this version reads.
export function decodePairingCode(text: string): MobilePairingCode | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith(PAIR_PREFIX)) return null
  try {
    const parsed = MobilePairingCode.safeParse(JSON.parse(new TextDecoder().decode(fromBase64Url(trimmed.slice(PAIR_PREFIX.length)))))
    return parsed.success && parsed.data.v === MOBILE_PROTOCOL_VERSION ? parsed.data : null
  } catch {
    return null
  }
}

// A push's tap target: the conversation, and which paired computer it is on (its public key).
export type MobileChatLink = { computer: string; conversation: string }

const CHAT_PREFIX = 'antumi://chat?'

export function encodeChatLink(link: MobileChatLink): string {
  return `${CHAT_PREFIX}c=${encodeURIComponent(link.computer)}&id=${encodeURIComponent(link.conversation)}`
}

// Parsed by hand: React Native's URLSearchParams has lacked get().
export function decodeChatLink(text: string): MobileChatLink | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith(CHAT_PREFIX)) return null
  const params = new Map<string, string>()
  try {
    for (const pair of trimmed.slice(CHAT_PREFIX.length).split('&')) {
      const at = pair.indexOf('=')
      if (at > 0) params.set(pair.slice(0, at), decodeURIComponent(pair.slice(at + 1)))
    }
  } catch {
    return null
  }
  const computer = params.get('c')
  const conversation = params.get('id')
  return computer && conversation ? { computer, conversation } : null
}

// What a phone said of itself in the handshake's last message; shown, never trusted.
export const MobileHello = z.object({
  name: z.string().trim().min(1).max(100).catch('Phone'),
  platform: MobilePlatform,
  app: z.string().max(50).catch('')
})
export type MobileHello = z.infer<typeof MobileHello>

// The cleartext first message on the socket, before Noise: it picks the pattern (pairing or a
// paired phone), and is bound into the handshake as the prologue, so it cannot be changed unseen.
export const MobileOpening = z.object({
  antumi: z.literal('mobile'),
  v: z.number().int(),
  mode: z.enum(['pair', 'connect']),
  pairing: z.string().max(100).optional()
})
export type MobileOpening = z.infer<typeof MobileOpening>

export function mobilePrologue(opening: MobileOpening): Uint8Array {
  return new TextEncoder().encode(`antumi-mobile/${opening.v}/${opening.mode}/${opening.pairing ?? ''}`)
}

// The gateway's own messages inside the encrypted link, apart from JSON-RPC frames.
export const MobileControl = z.union([
  z.object({ type: z.literal('pairing'), state: z.literal('confirming'), code: z.string() }),
  z.object({ type: z.literal('pairing'), state: z.literal('rejected'), reason: z.string() }),
  z.object({
    type: z.literal('welcome'),
    deviceId: z.string(),
    access: MobileAccess,
    computer: z.string(),
    serverVersion: z.string(),
    features: z.array(z.string()),
    home: z.object({ path: z.string(), windows: z.boolean() }).optional(),
    // Where the computer can be reached now, for the phone to keep: its addresses change.
    hosts: z.array(z.string()).max(16).optional(),
    // The bridges the computer is reachable through now; a phone keeps no others.
    bridges: z.array(z.string()).max(4).optional(),
    // This computer's bridge can push when the computer goes offline, so the phone leaves that
    // notice to it rather than showing its own. Present only when the relay is ready and this
    // phone agreed to the handoff; `version` orders changes. Kept for older phones: presence still
    // means "owned".
    offlinePush: z.object({ recovery: z.boolean(), version: z.number().int().nonnegative().optional() }).optional(),
    // The same handoff as an explicit snapshot, including a withdrawal (`relay: false`). A new
    // phone uses the version to ignore a stale welcome; an absent snapshot never overrides a
    // previously confirmed state.
    offlineState: z.object({ relay: z.boolean(), version: z.number().int().nonnegative(), available: z.boolean().optional() }).optional()
  }),
  z.object({ type: z.literal('closing'), reason: z.enum(['revoked', 'shutdown', 'replaced', 'error']).catch('error') })
])
export type MobileControl = z.infer<typeof MobileControl>
