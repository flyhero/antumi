import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_ACCOUNT, type AgentUsage } from '@antumi/protocol'
import { raccoon } from './raccoon-adapter'
import { desktopAuthFiles, desktopProfile, raccoonFiles, raccoonHome } from './raccoon-home'
import { RaccoonLoginPoints, raccoonUsage } from './raccoon-points'

const request = vi.fn<typeof fetch>()
const refresh = vi.fn()
const reading: AgentUsage = { agent: 'raccoon', status: 'ok', windows: [], plan: null, error: null, updatedAt: 0, resetCredits: null }
let root: string
let source: string
let device: string

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'antumi-points-'))
  vi.spyOn(os, 'homedir').mockReturnValue(root)
  vi.stubEnv('ANTUMI_HOME', path.join(root, 'antumi'))
  vi.stubEnv('APPDATA', root)
  vi.stubEnv('XDG_CONFIG_HOME', root)
  source = desktopAuthFiles()[0]!
  device = path.join(desktopProfile(), 'desktop-device-identity.json')
  mkdirSync(path.dirname(source), { recursive: true })
  writeFileSync(source, JSON.stringify({ access_token: 'test-token', refresh_token: 'private' }))
  writeFileSync(device, JSON.stringify({ clientDeviceId: 'test-device' }))
  vi.stubGlobal('fetch', request.mockReset())
  refresh.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('Raccoon balance on the user’s own login', () => {
  it.each([0, 12.5])('shows %s available points without quota windows', async (amount) => {
    request.mockResolvedValue(Response.json({ code: 0, data: { available_points: amount, daily_points: 999 } }))
    expect(await raccoon.usage?.()).toEqual({
      signedIn: true, windows: [], plan: null, wallet: { balance: String(amount), hasCredits: amount > 0, unlimited: false }
    })
    expect(request).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledWith('https://xiaohuanxiong.com/api/web/points/v1/balance', expect.objectContaining({
      headers: { Authorization: 'Bearer test-token', 'X-Client-Platform': expect.stringMatching(/^desktop-(macos|windows|linux)$/), 'X-Client-Device-ID': 'test-device' }
    }))
    expect(request.mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET')
    expect(JSON.parse(readFileSync(raccoonFiles(raccoonHome()).auth, 'utf8'))).toEqual({ access_token: 'test-token' })
    expect(JSON.parse(readFileSync(source, 'utf8')).refresh_token).toBe('private')
  })

  it('stays offline without a login or a device identity', async () => {
    rmSync(device)
    expect(await raccoonUsage()).toEqual({ signedIn: true, windows: [], plan: null })
    rmSync(source)
    expect(await raccoonUsage()).toEqual({ signedIn: false })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([401, 403])('maps HTTP %s to an expired sign-in', async (status) => {
    request.mockResolvedValue(new Response(null, { status }))
    await expect(raccoonUsage()).rejects.toMatchObject({ code: 'auth-expired', details: { httpStatus: status } })
  })

  it('rejects errors and unknown shapes without exposing account or token data', async () => {
    request.mockRejectedValueOnce(new Error('test-token'))
      .mockResolvedValueOnce(new Response('private'))
      .mockResolvedValueOnce(Response.json({ code: 1, message: 'private', data: { available_points: 42 } }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { available_points: null, owner_id: 'private' } }))
    for (let i = 0; i < 4; i++) {
      await expect(raccoonUsage()).rejects.toMatchObject({ code: 'request-failed', message: expect.not.stringMatching(/test-token|private/) })
    }
  })
})

describe('opt-in Raccoon login points', () => {
  const minute = 60_000
  const scheduler = () => new RaccoonLoginPoints(() => 'v1.2.3', refresh)
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-21T23:45:00+08:00') })
  })

  it('schedules nothing by default or when switched off', async () => {
    const points = scheduler()
    points.observed(reading)
    expect(vi.getTimerCount()).toBe(0)
    points.setEnabled(true)
    points.setEnabled(false)
    await vi.advanceTimersByTimeAsync(24 * 60 * minute)
    expect(vi.getTimerCount()).toBe(0)
    expect(request).not.toHaveBeenCalled()
  })

  it.each([true, false])('settles granted=%s across restarts and refreshes once per Shanghai day', async (granted) => {
    request.mockImplementation(async () => Response.json({ code: 0, data: { granted } }))
    const first = scheduler()
    first.setEnabled(true)
    first.setEnabled(true)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    expect(refresh).toHaveBeenCalledWith('raccoon', DEFAULT_ACCOUNT)
    expect(request).toHaveBeenCalledWith('https://xiaohuanxiong.com/api/web/desktop/v1/login/points/grant', expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ 'X-Client-Version': 'v1.2.3', Authorization: 'Bearer test-token', 'X-Client-Device-ID': 'test-device' })
    }))
    first.setEnabled(false)
    const next = scheduler()
    next.setEnabled(true)
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    next.observed(reading)
    await vi.advanceTimersByTimeAsync(14 * minute)
    expect(request).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(16 * minute)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    expect(request).toHaveBeenCalledTimes(2)
    next.setEnabled(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('claims again the same day for another account', async () => {
    const jwt = (sub: string) => `x.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.y`
    writeFileSync(source, JSON.stringify({ access_token: jwt('alice') }))
    request.mockImplementation(async () => Response.json({ code: 0, data: { granted: true } }))
    const points = scheduler()
    points.setEnabled(true)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    points.observed(reading)
    await vi.advanceTimersByTimeAsync(0)
    expect(request).toHaveBeenCalledOnce()
    points.setEnabled(false)
    writeFileSync(source, JSON.stringify({ access_token: jwt('bob') }))
    const next = scheduler()
    next.setEnabled(true)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    expect(request).toHaveBeenCalledTimes(2)
    next.setEnabled(false)
  })

  it('sends no client version where the desktop app was not detected', async () => {
    request.mockResolvedValue(Response.json({ code: 0, data: { granted: false } }))
    const points = new RaccoonLoginPoints(() => null, refresh)
    points.setEnabled(true)
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    const headers = request.mock.calls[0]?.[1]?.headers as Record<string, string>
    expect(headers).not.toHaveProperty('X-Client-Version')
    expect(headers.Authorization).toBe('Bearer test-token')
    points.setEnabled(false)
  })

  it('backs off on service errors and malformed replies, then stops retrying after success', async () => {
    request.mockResolvedValueOnce(Response.json({ code: 1, data: { granted: true } }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: {} }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { granted: false } }))
    const points = scheduler()
    points.setEnabled(true)
    for (const minutes of [10, 20]) {
      await vi.advanceTimersByTimeAsync(0)
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
      points.observed(reading)
      await vi.advanceTimersByTimeAsync((minutes - 1) * minute)
      expect(refresh).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledTimes(minutes / 10)
      await vi.advanceTimersByTimeAsync(minute)
    }
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(60 * minute)
    expect(request).toHaveBeenCalledTimes(3)
    points.setEnabled(false)
  })
})
