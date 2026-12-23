import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { autostartUnit, BackendAutostartService, type AutostartHost } from './backend-autostart'

// Symlinks and executable bits as Linux has them; the feature is Linux's alone.
describe.skipIf(process.platform === 'win32')('backend autostart', () => {
  let home: string
  let lingering: boolean
  let allowed: boolean
  const loginctl = vi.fn(async (args: string[]) => {
    if (args.includes('enable-linger')) {
      if (!allowed) throw new Error('Could not enable linger: Access denied')
      lingering = true
      return ''
    }
    return `Linger=${lingering ? 'yes' : 'no'}\n`
  })
  const host = (over: Partial<AutostartHost> = {}): AutostartHost => ({
    platform: 'linux', home, systemd: () => true, machineId: async () => 'abc123', loginctl, user: 'dev', ...over
  })
  const units = () => path.join(home, '.config/systemd/user')
  const unit = () => path.join(units(), 'antumi-backend.service')
  const link = () => path.join(units(), 'default.target.wants/antumi-backend.service')

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'antumi-autostart-'))
    lingering = false
    allowed = true
    loginctl.mockClear()
    await mkdir(path.join(home, '.antumi/bin'), { recursive: true })
    await writeFile(path.join(home, '.antumi/bin/antumi-phone'), '#!/bin/sh\n')
    await chmod(path.join(home, '.antumi/bin/antumi-phone'), 0o755)
  })
  afterEach(() => rm(home, { recursive: true, force: true }))

  it('writes nothing until it is turned on', async () => {
    expect(await new BackendAutostartService(host()).status()).toEqual({ supported: true, enabled: false, lingering: false, user: 'dev' })
    expect(await readdir(home)).toEqual(['.antumi'])
    expect(loginctl.mock.calls.flat(2)).not.toContain('enable-linger')
  })

  it('installs the unit for the next boot and lets it run with nobody logged in', async () => {
    const service = new BackendAutostartService(host())
    expect(await service.set(true)).toEqual({ supported: true, enabled: true, lingering: true, user: 'dev' })
    expect(await readFile(unit(), 'utf8')).toBe(autostartUnit('abc123'))
    expect(await readlink(link())).toBe(unit())
    expect(await readdir(units())).toEqual(['antumi-backend.service', 'default.target.wants'])
    // Again, as another computer's app might.
    expect((await service.set(true)).enabled).toBe(true)
  })

  it('removes what it wrote, and leaves lingering and the user\'s own units alone', async () => {
    const service = new BackendAutostartService(host())
    await service.set(true)
    expect(await service.set(false)).toEqual({ supported: true, enabled: false, lingering: true, user: 'dev' })
    expect(await readdir(units())).toEqual([])
    expect(loginctl.mock.calls.flat(2)).not.toContain('disable-linger')
    await service.set(true)
    await writeFile(path.join(units(), 'default.target.wants/mine.service'), '')
    await service.set(false)
    expect(await readdir(path.join(units(), 'default.target.wants'))).toEqual(['mine.service'])
  })

  it('writes nothing when the user may not linger', async () => {
    allowed = false
    await expect(new BackendAutostartService(host()).set(true)).rejects.toMatchObject({ reason: 'backend-autostart-linger', detail: expect.stringContaining('Access denied') })
    expect(await readdir(home)).toEqual(['.antumi'])
  })

  it('is refused off Linux, without systemd, and where no desktop left the helper', async () => {
    for (const over of [{ platform: 'darwin' }, { systemd: () => false }, { home: path.join(home, 'other') }] satisfies Partial<AutostartHost>[]) {
      const service = new BackendAutostartService(host(over))
      expect((await service.status()).supported).toBe(false)
      await expect(service.set(true)).rejects.toMatchObject({ reason: 'backend-autostart-unsupported' })
    }
  })

  it('names the data home where the server puts it elsewhere, quoted for systemd', () => {
    expect(autostartUnit('id')).not.toContain('ANTUMI_HOME')
    expect(autostartUnit('id', '/data/100% "mine"')).toContain('Environment="ANTUMI_HOME=/data/100%% \\"mine\\""\n')
  })
})
