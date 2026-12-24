import { describe, expect, it } from 'vitest'
import { base64Url, encodeWebScanLink } from '@antumi/protocol'
import { mobileDeviceId } from '@antumi/protocol/mobile'
import { readWebScan, webScanComputer, webScanStage } from './web-sign-in'

const keyOf = (byte: number) => new Uint8Array(32).fill(byte)
const computers = [1, 2].map((byte) => ({ key: base64Url.encode(keyOf(byte)) }))

describe('signing a web page in', () => {
  it('reads the code scanned or typed', () => {
    expect(readWebScan(encodeWebScanLink({ computer: 'c0ffee', code: '01234567' }))).toEqual({ computer: 'c0ffee', code: '01234567' })
    expect(readWebScan(' 0123 4567 ')).toEqual({ code: '01234567' })
    for (const other of ['', '1234', 'antumi://pair?p=x', 'https://example.com']) expect(readWebScan(other), other).toBeNull()
  })

  it('asks the computer the page is on, not the one the phone shows', () => {
    const [first, second] = computers
    const scan = { code: '01234567', computer: mobileDeviceId(keyOf(2)) }
    expect(webScanComputer(scan, computers, first!.key)).toBe(second)
    expect(webScanComputer({ code: '01234567' }, computers, first!.key)).toBe(first)
    expect(webScanComputer({ ...scan, computer: mobileDeviceId(keyOf(3)) }, computers, first!.key)).toBeNull()
    expect(webScanComputer({ code: '01234567' }, computers, null)).toBeNull()
  })

  it('says what keeps the computer from being asked', () => {
    const link = { status: 'online', access: 'operate' as const, features: ['web-scan-sign-in'] }
    expect(webScanStage(link)).toBe('ready')
    expect(webScanStage({ ...link, access: 'view' })).toBe('view-only')
    expect(webScanStage({ ...link, features: [] })).toBe('old-core')
    expect(webScanStage({ ...link, status: 'connecting', features: null })).toBe('connecting')
    expect(webScanStage({ ...link, status: 'offline' })).toBe('offline')
  })
})
