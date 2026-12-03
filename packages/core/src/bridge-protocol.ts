// What the bridge (bridge-server.ts) and the gateway's link to it (bridge-link.ts) say to each other
// (docs/MOBILE.md). A computer keeps a control socket open; a phone asks for that computer by its
// bridge id; the bridge tells the computer, which opens a socket for that phone, and from then on
// the bridge passes each message across unchanged. Those messages are the phone link's Noise
// traffic, which the bridge cannot read.
//
// Without zod or @antumi/protocol: the bridge is bundled from this into a script pasted on a
// server, and must stay small.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

// MOBILE_BRIDGE_DEFAULT_PORT in @antumi/protocol; a test keeps the two the same.
export const BRIDGE_DEFAULT_PORT = 7830

export const isBridgeId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value)
export const isBridgeStream = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{16}$/.test(value)

export const bridgePaths = {
  computer: (id: string) => `/v1/computer/${id}`,
  phone: (id: string) => `/v1/phone/${id}`,
  accept: (id: string, stream: string) => `/v1/accept/${id}/${stream}`
}

// What the bridge tells a computer on its control socket. On `incoming`, a phone waits on `stream`;
// `from` is its address, for the gateway's failure limits only. `features` names what the bridge
// can do beyond carrying messages (a computer from before them sends none). `notify` explains why
// an otherwise reachable bridge cannot take notices, so the desktop can tell a missing trusted
// channel from a missing approved destination. `notifyStatus` answers a notice handoff: the
// computer only lets a phone stop watching once the bridge says it accepted that phone's
// destination.
export type BridgeNotifyReason = 'no-tls' | 'no-destination'
export type BridgeControl =
  | { type: 'ready'; features: string[]; notify?: BridgeNotifyReason }
  | { type: 'incoming'; stream: string; from: string }
  | BridgeNotifyStatus

// The two stages of a handoff. `prepare` validates every destination and changes nothing; `commit`
// installs exactly the destinations the bridge accepted. Until the commit is acknowledged the phone
// keeps its own notice, so a destination the bridge cannot reach never silences it.
export type BridgeNotifyPhase = 'prepare' | 'commit'

export type BridgeNotifyStatus = {
  type: 'notifyStatus'
  version: number
  phase: BridgeNotifyPhase
  accepted: string[]
  rejected: { id: string; reason: string }[]
}

// An ntfy-style address one paired phone's bridge posts to while the computer itself cannot. Each
// phone has its own recipient, switch and recovery choice; the computer sends them only over its
// authenticated control socket, and the bridge keeps them in memory, never on disk.
export type BridgeNotifyDevice = {
  // The paired phone's id, so the bridge keys each phone's notice apart.
  id: string
  // The name to show, which the user set on the computer.
  name: string
  url: string
  recovery: boolean
  // The computer's offset from UTC, so its "last online" reads in its own time zone.
  utcOffsetMinutes: number
}

// Capabilities a bridge advertises in `ready`. Each form is a new name: a bridge that only knows
// `notify-v1` carries one shared topic, `notify-v2` pushes per phone without confirming ownership,
// and `notify-v3` adds the prepare/commit handoff and requires a confidential control link. A
// computer only hands a phone's notice to a bridge whose form it understands.
export const BRIDGE_NOTIFY_FEATURE = 'notify-v3'
const BRIDGE_FEATURES_MAX = 16
const BRIDGE_NOTIFY_URL_MAX = 500
const BRIDGE_NOTIFY_NAME_MAX = 100
const BRIDGE_NOTIFY_DEVICES_MAX = 64

// What a computer may tell its bridge about offline notices; null turns every one off. `version`
// grows with each change, so a message overtaken by a newer one can be ignored. A `commit` normally
// follows the bridge's acceptance of the matching `prepare`; a computer that does not know this
// form sends only `commit` and the bridge validates it itself.
export type BridgeNotifyMessage = { type: 'notify'; notify: BridgeNotifyDevice[] | null; version: number; phase: BridgeNotifyPhase }

// A push address may carry a topic, which is a bearer secret: it must not cross the bridge's plain
// control link, nor sit in a log. Only the computer and the socket's secret can open it.
const NOTIFY_KEY_LABEL = 'antumi-bridge-notify-v1\0'
const NOTIFY_IV_BYTES = 12
const NOTIFY_TAG_BYTES = 16
const NOTIFY_SEALED_MAX = 60_000

function notifyKey(secret: string): Buffer {
  return createHash('sha256').update(NOTIFY_KEY_LABEL).update(secret).digest()
}

export function sealNotify(notify: BridgeNotifyDevice[] | null, version: number, secret: string, phase: BridgeNotifyPhase = 'commit'): string {
  const iv = randomBytes(NOTIFY_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', notifyKey(secret), iv)
  const body = Buffer.concat([cipher.update(JSON.stringify({ notify, version, phase }), 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function notifyDevice(value: unknown): BridgeNotifyDevice | undefined {
  if (!isRecord(value)) return undefined
  const { id, name, url, recovery, utcOffsetMinutes } = value
  if (typeof id !== 'string' || id.length === 0 || id.length > 100) return undefined
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > BRIDGE_NOTIFY_NAME_MAX) return undefined
  if (typeof url !== 'string' || url.length > BRIDGE_NOTIFY_URL_MAX || !/^https?:\/\//i.test(url)) return undefined
  if (typeof recovery !== 'boolean') return undefined
  if (typeof utcOffsetMinutes !== 'number' || !Number.isInteger(utcOffsetMinutes) || utcOffsetMinutes < -840 || utcOffsetMinutes > 840) return undefined
  return { id, name: name.trim(), url, recovery, utcOffsetMinutes }
}

function notifyList(value: unknown): BridgeNotifyDevice[] | null | undefined {
  if (value === null) return null
  if (!Array.isArray(value) || value.length > BRIDGE_NOTIFY_DEVICES_MAX) return undefined
  const devices: BridgeNotifyDevice[] = []
  for (const entry of value) {
    const device = notifyDevice(entry)
    if (!device) return undefined
    devices.push(device)
  }
  return devices
}

export function openNotify(sealed: string, secret: string): BridgeNotifyMessage | null {
  if (sealed.length > NOTIFY_SEALED_MAX) return null
  const raw = Buffer.from(sealed, 'base64')
  if (raw.length < NOTIFY_IV_BYTES + NOTIFY_TAG_BYTES) return null
  try {
    const decipher = createDecipheriv('aes-256-gcm', notifyKey(secret), raw.subarray(0, NOTIFY_IV_BYTES))
    decipher.setAuthTag(raw.subarray(NOTIFY_IV_BYTES, NOTIFY_IV_BYTES + NOTIFY_TAG_BYTES))
    const text = Buffer.concat([decipher.update(raw.subarray(NOTIFY_IV_BYTES + NOTIFY_TAG_BYTES)), decipher.final()]).toString('utf8')
    const message: unknown = JSON.parse(text)
    if (!isRecord(message)) return null
    const notify = notifyList(message.notify)
    if (notify === undefined) return null
    const version = message.version
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) return null
    // An older computer sends no phase; it means the one step it knows.
    const phase = message.phase === 'prepare' ? 'prepare' : 'commit'
    return { type: 'notify', notify, version, phase }
  } catch {
    return null
  }
}

// The control socket's message: only the sealed form, opened with the secret that same socket
// proved with. An older computer's plaintext form fails here and is ignored.
export function bridgeNotifyMessage(text: string, secret: string): BridgeNotifyMessage | null {
  const message = parsed(text)
  if (message?.type !== 'notify' || typeof message.sealed !== 'string') return null
  return openNotify(message.sealed, secret)
}

function parsed(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null
  } catch {
    return null
  }
}

// The first message on each of a computer's sockets. The bridge keeps the secret's hash the first
// time it sees the id, and turns away any other secret for it after.
export function bridgeHelloSecret(text: string): string | null {
  const secret = parsed(text)?.secret
  return typeof secret === 'string' && secret.length >= 32 && secret.length <= 100 ? secret : null
}

export function bridgeControl(text: string): BridgeControl | null {
  const message = parsed(text)
  if (message?.type === 'ready') {
    const features = Array.isArray(message.features)
      ? message.features.filter((feature): feature is string => typeof feature === 'string' && feature.length <= 40).slice(0, BRIDGE_FEATURES_MAX)
      : []
    const notify = message.notify === 'no-tls' || message.notify === 'no-destination' ? message.notify : undefined
    return { type: 'ready', features, ...(notify ? { notify } : {}) }
  }
  if (message?.type === 'incoming' && isBridgeStream(message.stream) && typeof message.from === 'string' && message.from.length <= 64) {
    return { type: 'incoming', stream: message.stream, from: message.from }
  }
  if (message?.type === 'notifyStatus') {
    const version = message.version
    const phase = message.phase === 'prepare' ? 'prepare' : message.phase === 'commit' ? 'commit' : undefined
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0 || !phase) return null
    const accepted = Array.isArray(message.accepted)
      ? message.accepted.filter((id): id is string => typeof id === 'string' && id.length <= 100).slice(0, BRIDGE_NOTIFY_DEVICES_MAX)
      : undefined
    const rejected = Array.isArray(message.rejected)
      ? message.rejected.flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.length > 100 || typeof entry.reason !== 'string') return []
        return [{ id: entry.id, reason: entry.reason.slice(0, 80) }]
      }).slice(0, BRIDGE_NOTIFY_DEVICES_MAX)
      : undefined
    if (!accepted || !rejected) return null
    return { type: 'notifyStatus', version, phase, accepted, rejected }
  }
  return null
}

// host or host:port, as the user gave it, to the bridge's base URL. An address may carry its own
// scheme: `wss://bridge.example.com` is how a TLS reverse proxy is named (docs/MOBILE.md).
export function bridgeUrl(address: string): string {
  const trimmed = address.trim().replace(/\/+$/, '')
  if (/^wss?:\/\//i.test(trimmed)) return trimmed
  return /:\d+$/.test(trimmed) ? `ws://${trimmed}` : `ws://${trimmed}:${BRIDGE_DEFAULT_PORT}`
}

export function bridgePhoneUrl(address: string, id: string): string {
  return `${bridgeUrl(address)}${bridgePaths.phone(id)}`
}

// The same downstream destination written two ways (`/a/../topic`, an uppercase host, a default
// port, a fragment) is one bearer topic. Registration refuses a second phone on it rather than
// pretending per-device isolation and deduplicating POSTs afterwards. Null when it is not a URL.
export function normalizeNotifyUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`
  } catch {
    return null
  }
}
