import { base64UrlDecode } from './bytes'
import { blake2s } from './crypto/blake2s'
import { isRecord, textOf } from './json'
import type { JsonValue } from './json'

// Signing a web page in from this phone (docs/WEB.md, 扫码登录): the code read or typed, and whether
// the computer it is for can be asked now. As packages/mobile/src/web-sign-in.ts and protocol's
// decodeWebScanLink.

export interface WebScan {
  code: string
  // null for typed digits, which are for the current computer.
  computer: string | null
}

// Which browser waits, and the address it has open.
export interface WebScanRequest {
  name: string
  origin: string
}

const LINK = /^antumi:\/\/web\?c=([\w-]{1,100})&code=(\d{8})$/

export function readWebScan(text: string): WebScan | null {
  const digits = text.replace(/\s/g, '')
  if (/^\d{8}$/.test(digits)) return { code: digits, computer: null }
  const match = LINK.exec(text.trim())
  return match === null ? null : { code: match[2], computer: match[1] }
}

// protocol's mobileDeviceId, of a computer's key as this phone keeps it.
export function computerId(key: string): string {
  let id = ''
  for (const byte of blake2s(base64UrlDecode(key)).subarray(0, 10)) id += byte.toString(16).padStart(2, '0')
  return id
}

// 'connecting', 'offline', 'view-only', 'old-core' or 'ready'.
export function webScanStage(status: string, access: string | null, features: string[] | null): string {
  if (status === 'connecting') return 'connecting'
  if (status !== 'online' || features === null) return 'offline'
  if (access !== 'operate') return 'view-only'
  return features.indexOf('web-scan-sign-in') >= 0 ? 'ready' : 'old-core'
}

export function parseWebScanRequest(value: JsonValue): WebScanRequest | null {
  return isRecord(value) ? { name: textOf(value['name'], ''), origin: textOf(value['origin'], '') } : null
}
