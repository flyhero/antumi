import { describe, expect, it } from 'vitest'
import { base64Url, encodeWebScanLink } from '@antumi/protocol'
import { mobileDeviceId } from '@antumi/protocol/mobile'
import { computerId, readWebScan, webScanStage } from '../entry/src/main/ets/link/web-scan'
import { random } from './fixture'

describe('signing a web page in from the HarmonyOS app', () => {
  it('reads the code protocol writes, or eight digits typed', () => {
    expect(readWebScan(` ${encodeWebScanLink({ computer: 'c0ffee', code: '01234567' })}\n`)).toEqual({ code: '01234567', computer: 'c0ffee' })
    expect(readWebScan('0123 4567')).toEqual({ code: '01234567', computer: null })
    for (const other of ['', '1234567', '123456789', 'antumi://pair?p=x', 'antumi://web?c=c0ffee&code=1', 'https://example.com']) expect(readWebScan(other), other).toBeNull()
  })

  it('knows a computer by the id protocol gives its key', () => {
    for (let round = 0; round < 20; round++) {
      const key = random(32)
      expect(computerId(base64Url.encode(key))).toBe(mobileDeviceId(key))
    }
  })

  it('says what keeps the computer from being asked', () => {
    expect(webScanStage('online', 'operate', ['web-scan-sign-in'])).toBe('ready')
    expect(webScanStage('online', 'view', ['web-scan-sign-in'])).toBe('view-only')
    expect(webScanStage('online', 'operate', [])).toBe('old-core')
    expect(webScanStage('connecting', 'operate', null)).toBe('connecting')
    expect(webScanStage('offline', 'operate', null)).toBe('offline')
  })
})
