import { base64UrlDecode, utf8Decode, utf8Encode } from './bytes'

// What the phone and the gateway say outside JSON-RPC: the QR code, the cleartext opening, the
// hello in the handshake and the gateway's control messages. The same shapes as
// packages/protocol/src/mobile.ts, checked by hand since zod does not run under ArkTS.

export const MOBILE_PROTOCOL_VERSION = 1
const PAIR_PREFIX = 'antumi://pair?p='

// What the QR code carries; binary fields stay base64url as given.
export interface PairingCode {
  v: number
  name: string
  key: string
  pairing: string
  psk: string
  port: number
  hosts: string[]
  bridges: string[]
}

export interface MobileHello {
  name: string
  platform: string
  app: string
}

export interface MobileOpening {
  antumi: string
  v: number
  mode: string
  pairing?: string
}

export interface Welcome {
  deviceId: string
  access: string
  computer: string
  serverVersion: string
  features: string[]
  hosts: string[] | null
  bridges: string[] | null
}

// One control message, or null when the text is not one this version reads.
export interface Control {
  type: string
  // pairing: 'confirming' or 'rejected'
  state: string
  code: string
  reason: string
  welcome: Welcome | null
}

type Json = string | number | boolean | null | Json[] | JsonObject
interface JsonObject {
  [key: string]: Json
}

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: Json | undefined): string | null {
  return typeof value === 'string' ? value : null
}

function strings(value: Json | undefined, max: number): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    out.push(item)
  }
  return out
}

export function parseJson(raw: string): Json | undefined {
  try {
    return JSON.parse(raw) as Json
  } catch {
    return undefined
  }
}

// null for anything that is not a pairing code this version reads.
export function decodePairingCode(raw: string): PairingCode | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith(PAIR_PREFIX)) return null
  let json: Json | undefined
  try {
    json = parseJson(utf8Decode(base64UrlDecode(trimmed.slice(PAIR_PREFIX.length))))
  } catch {
    return null
  }
  if (!isObject(json)) return null
  const v = json['v']
  const name = text(json['name'])
  const key = text(json['key'])
  const pairing = text(json['pairing'])
  const psk = text(json['psk'])
  const port = json['port']
  const hosts = strings(json['hosts'], 16)
  const bridges = json['bridges'] === undefined ? [] : strings(json['bridges'], 4)
  if (v !== MOBILE_PROTOCOL_VERSION || name === null || name.length > 200 || key === null || pairing === null || psk === null) return null
  if (typeof port !== 'number' || !Number.isInteger(port) || hosts === null || bridges === null) return null
  return { v: v, name: name, key: key, pairing: pairing, psk: psk, port: port, hosts: hosts, bridges: bridges }
}

export function mobilePrologue(opening: MobileOpening): Uint8Array {
  return utf8Encode(`antumi-mobile/${opening.v}/${opening.mode}/${opening.pairing ?? ''}`)
}

export function openingJson(opening: MobileOpening): string {
  const out: Record<string, string | number> = { antumi: opening.antumi, v: opening.v, mode: opening.mode }
  if (opening.pairing !== undefined) out['pairing'] = opening.pairing
  return JSON.stringify(out)
}

export function helloJson(hello: MobileHello): string {
  return JSON.stringify({ name: hello.name, platform: hello.platform, app: hello.app })
}

function welcomeOf(value: JsonObject): Welcome | null {
  const deviceId = text(value['deviceId'])
  const access = text(value['access'])
  const computer = text(value['computer'])
  const serverVersion = text(value['serverVersion'])
  const features = strings(value['features'], 1000)
  if (deviceId === null || access === null || computer === null || serverVersion === null || features === null) return null
  const hosts = value['hosts'] === undefined ? null : strings(value['hosts'], 16)
  const bridges = value['bridges'] === undefined ? null : strings(value['bridges'], 4)
  return { deviceId: deviceId, access: access, computer: computer, serverVersion: serverVersion, features: features, hosts: hosts, bridges: bridges }
}

// The gateway's own message inside a frame ({ mobile: ... }), or null for a JSON-RPC frame.
export function controlOf(frame: string): Control | null {
  const json = parseJson(frame)
  if (!isObject(json)) return null
  const mobile = json['mobile']
  if (!isObject(mobile)) return null
  const type = text(mobile['type'])
  if (type === 'pairing') {
    const state = text(mobile['state'])
    if (state === 'confirming') return { type: type, state: state, code: text(mobile['code']) ?? '', reason: '', welcome: null }
    if (state === 'rejected') return { type: type, state: state, code: '', reason: text(mobile['reason']) ?? 'rejected', welcome: null }
    return null
  }
  if (type === 'welcome') {
    const welcome = welcomeOf(mobile)
    return welcome === null ? null : { type: type, state: '', code: '', reason: '', welcome: welcome }
  }
  if (type === 'closing') {
    const reason = text(mobile['reason'])
    const known = reason === 'revoked' || reason === 'shutdown' || reason === 'replaced' ? reason : 'error'
    return { type: type, state: '', code: '', reason: known, welcome: null }
  }
  return null
}
