import { base64Url, decodeWebScanLink, WebScanCode, type MobileAccess } from '@antumi/protocol'
import { mobileDeviceId } from '@antumi/protocol/mobile'

// Signing a web page in from this phone (docs/WEB.md, 扫码登录): the code read or typed, and whether
// the computer it is for can be asked now.

export type WebScan = {
  code: string
  // Absent for typed digits, which are for the current computer.
  computer?: string
}

export function readWebScan(text: string): WebScan | null {
  const digits = WebScanCode.safeParse(text.replace(/\s/g, ''))
  return digits.success ? { code: digits.data } : decodeWebScanLink(text)
}

export function webScanComputer<Computer extends { key: string }>(scan: WebScan, computers: readonly Computer[], current: string | null): Computer | null {
  return computers.find((each) => scan.computer === undefined ? each.key === current : mobileDeviceId(base64Url.decode(each.key)) === scan.computer) ?? null
}

export type WebScanStage = 'connecting' | 'offline' | 'view-only' | 'old-core' | 'ready'

export function webScanStage(link: { status: string; access: MobileAccess | null; features: readonly string[] | null }): WebScanStage {
  if (link.status !== 'online' || !link.features) return link.status === 'connecting' ? 'connecting' : 'offline'
  if (link.access !== 'operate') return 'view-only'
  return link.features.includes('web-scan-sign-in') ? 'ready' : 'old-core'
}
