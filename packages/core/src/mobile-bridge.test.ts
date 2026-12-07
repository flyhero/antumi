import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MobileBridgeSettings } from './mobile-bridge'

describe('bridge access codes', () => {
  const dirs: string[] = []
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function settings() {
    const dir = await mkdtemp(path.join(tmpdir(), 'antumi-bridge-code-'))
    dirs.push(dir)
    return { dir, bridge: new MobileBridgeSettings(dir) }
  }

  it('generates a stable code before any computer has connected', async () => {
    const { dir, bridge } = await settings()
    const code = await bridge.installationAccessCode()
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await bridge.installationAccessCode()).toBe(code)
    expect(await new MobileBridgeSettings(dir).installationAccessCode()).toBe(code)
    expect(bridge.gatewayConfig()).toBeNull()
    if (process.platform !== 'win32') expect((await stat(path.join(dir, 'bridge-install-code.json'))).mode & 0o777).toBe(0o600)
  })

  it('keeps the latest customized install code across overlapping requests and restarts', async () => {
    const { dir, bridge } = await settings()
    await Promise.all([bridge.installationAccessCode('first-access-code'), bridge.installationAccessCode('second-access-code')])
    expect(await new MobileBridgeSettings(dir).installationAccessCode()).toBe('second-access-code')
    await expect(bridge.installationAccessCode('')).rejects.toThrow()
  })

  it('stores the connection code privately and lets a legacy bridge use no code', async () => {
    const { dir, bridge } = await settings()
    const code = 'private-access-code'
    await bridge.configure('bridge.example', code)
    const id = bridge.gatewayConfig()?.id
    expect(new MobileBridgeSettings(dir).gatewayConfig()?.accessCode).toBe(code)
    expect(JSON.stringify(bridge.status())).not.toContain(code)
    expect(bridge.phoneUrls().join()).not.toContain(code)
    if (process.platform !== 'win32') expect((await stat(path.join(dir, 'bridge.json'))).mode & 0o777).toBe(0o600)
    await bridge.configure('legacy.example')
    expect(bridge.gatewayConfig()?.id).toBe(id)
    expect(bridge.gatewayConfig()?.accessCode).toBeUndefined()
    expect(await readFile(path.join(dir, 'bridge.json'), 'utf8')).not.toContain(code)
  })
})
