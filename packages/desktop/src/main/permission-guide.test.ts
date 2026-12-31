import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PermissionCommand, PermissionView, type Access } from '../shared/mac-permissions'
import { checkDirectory, PermissionGuide, type PermissionSystem } from './permission-guide'

describe('macOS permission guide', () => {
  let home: string
  let file: string
  const system = {
    canReset: true,
    media: vi.fn<PermissionSystem['media']>(),
    disk: vi.fn<PermissionSystem['disk']>(),
    request: vi.fn<PermissionSystem['request']>(),
    settings: vi.fn<PermissionSystem['settings']>(),
    reset: vi.fn<PermissionSystem['reset']>(),
    check: vi.fn<PermissionSystem['check']>()
  }
  const launch = (version = '1') => new PermissionGuide(file, version, system)

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'antumi-permissions-'))
    file = join(home, 'progress.json')
    vi.resetAllMocks()
    system.media.mockReturnValue('unknown')
    system.disk.mockResolvedValue('unknown')
    system.check.mockResolvedValue('granted')
    system.reset.mockResolvedValue(true)
  })
  afterEach(async () => { await rm(home, { recursive: true, force: true }) })

  it('does nothing on first launch, normal restart or update', async () => {
    expect(await launch().run('resume')).toBeNull()
    const guide = launch()
    const view = PermissionView.parse(await guide.run('manage'))
    expect(view.access.documents).toBe('unknown')
    await guide.run('finish')
    vi.clearAllMocks()
    expect(await launch().run('resume')).toBeNull()
    expect(await launch('2').run('resume')).toBeNull()
    for (const fn of [system.media, system.disk, system.check, system.settings, system.request, system.reset]) {
      expect(fn).not.toHaveBeenCalled()
    }
  })

  it('returns once from a system relaunch and never replays a folder request', async () => {
    const guide = launch()
    await guide.run('manage')
    system.settings.mockImplementationOnce(async () => {
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: '1', selected: 'documents' })
    })
    await guide.run({ action: 'settings', key: 'documents' })
    expect((await launch().run('resume'))?.selected).toBe('documents')
    expect(await launch().run('resume')).toBeNull()
    expect(system.check).not.toHaveBeenCalled()
    expect(system.settings).toHaveBeenCalledTimes(1)
  })

  it.each(['finish', 'refresh', 'update', 'error', 'corrupt'] as const)('drops a pending return on %s', async (reason) => {
    const guide = launch()
    await guide.run('manage')
    if (reason === 'error') system.settings.mockRejectedValueOnce(new Error('failed'))
    await guide.run({ action: 'settings', key: 'disk' })
    if (reason === 'finish' || reason === 'refresh') await guide.run(reason)
    if (reason === 'corrupt') await writeFile(file, '{')
    expect(await launch(reason === 'update' ? '2' : '1').run('resume')).toBeNull()
    expect(await launch().run('resume')).toBeNull()
  })

  it('checks only the chosen folder and drops stale results when disk access changes', async () => {
    const guide = launch()
    system.disk.mockResolvedValue('granted')
    await guide.run('manage')
    await guide.run({ action: 'request', key: 'documents' })
    expect((await guide.run('refresh'))?.access.documents).toBe('granted')
    system.disk.mockResolvedValue('blocked')
    expect((await guide.run('refresh'))?.access.documents).toBe('unknown')
    await guide.run('finish')
    await guide.run('manage')
    expect(system.check.mock.calls).toEqual([['documents']])
    expect(await launch('2').run('resume')).toBeNull()
  })

  it('never resets full disk access, a fresh prompt or a restricted permission', async () => {
    const guide = launch()
    system.disk.mockResolvedValue('blocked')
    system.media.mockImplementation((key) => key === 'screen' ? 'restricted' : 'prompt')
    await guide.run('manage')
    for (const key of ['screen', 'microphone', 'disk'] as const) await guide.run({ action: 'reset', key })
    expect(system.reset).not.toHaveBeenCalled()
    expect(system.request).not.toHaveBeenCalled()
  })

  it('rechecks after returning from Settings and never resets a working permission', async () => {
    const guide = launch()
    system.media.mockReturnValue('blocked')
    await guide.run('manage')
    await guide.run({ action: 'request', key: 'screen' })
    expect(system.settings).toHaveBeenCalledWith('screen')
    system.media.mockReturnValue('granted')
    expect((await guide.run('refresh'))?.access.screen).toBe('granted')
    await guide.run({ action: 'reset', key: 'screen' })
    expect(system.reset).not.toHaveBeenCalled()
  })

  it('asks to reset only the selected folder, respects cancellation and tests the actual read again', async () => {
    const guide = launch()
    system.check.mockResolvedValue('blocked')
    await guide.run('manage')
    await guide.run({ action: 'request', key: 'downloads' })
    system.reset.mockResolvedValueOnce(false)
    expect((await guide.run({ action: 'reset', key: 'downloads' }))?.access.downloads).toBe('blocked')
    system.check.mockResolvedValueOnce('blocked').mockResolvedValueOnce('granted')
    expect((await guide.run({ action: 'reset', key: 'downloads' }))?.access.downloads).toBe('granted')
    expect(system.reset.mock.calls).toEqual([['downloads'], ['downloads']])
    expect(system.check).toHaveBeenCalledTimes(4)
  })

  it('does not remove access restored in System Settings or reset unavailable folders', async () => {
    const guide = launch()
    await guide.run('manage')
    system.check.mockResolvedValueOnce('blocked')
    await guide.run({ action: 'request', key: 'desktop' })
    expect((await guide.run({ action: 'reset', key: 'desktop' }))?.access.desktop).toBe('granted')
    system.check.mockResolvedValueOnce('unavailable')
    await guide.run({ action: 'request', key: 'downloads' })
    await guide.run({ action: 'reset', key: 'downloads' })
    expect(system.reset).not.toHaveBeenCalled()
  })

  it('does not automatically retry a rejected request or grant access on a failed reset', async () => {
    const guide = launch()
    let mic: Access = 'unknown'
    system.media.mockImplementation((key) => key === 'microphone' ? mic : 'unknown')
    system.request.mockImplementationOnce(async () => { mic = 'blocked' })
    await guide.run('manage')
    await guide.run({ action: 'request', key: 'microphone' })
    system.reset.mockRejectedValueOnce(new Error('reset unavailable'))
    expect((await guide.run({ action: 'reset', key: 'microphone' }))?.error).toBe('reset')
    await guide.run('finish')
    expect(await launch('2').run('resume')).toBeNull()
    expect(system.request).toHaveBeenCalledTimes(1)
  })

  it('inspects a real empty directory and does not confuse missing paths with denial', async () => {
    expect(await checkDirectory(home)).toBe('granted')
    expect(await checkDirectory(file)).toBe('unavailable')
    await writeFile(file, 'not a directory')
    expect(await checkDirectory(file)).toBe('unavailable')
    expect(await checkDirectory(home)).toBe('granted')
  })

  it('accepts no path, service, app identifier or internal update command from the renderer', () => {
    for (const input of ['snapshot', { action: 'request', key: 'camera' }, { action: 'reset', key: 'All' },
      { action: 'reset', key: 'screen', bundle: 'other' }, { action: 'request', key: 'desktop', path: '/' }]) {
      expect(PermissionCommand.safeParse(input).success).toBe(false)
    }
  })
})
