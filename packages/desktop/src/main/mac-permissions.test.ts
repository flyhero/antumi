import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUNDLE_ID } from './app-bundle-swap'
import { macPermissionGuide } from './mac-permissions'

const mac = vi.hoisted(() => ({
  home: '',
  id: '',
  packaged: true,
  confirm: vi.fn(),
  media: vi.fn(),
  ask: vi.fn(),
  sources: vi.fn(),
  open: vi.fn(),
  reveal: vi.fn(),
  directory: vi.fn(),
  exec: vi.fn()
}))

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  open: mac.directory
}))

vi.mock('electron', () => ({
  app: {
    getPath: (key: string) => key === 'exe' ? '/Applications/Antumi.app/Contents/MacOS/Antumi' : mac.home,
    getVersion: () => '1',
    get isPackaged() { return mac.packaged }
  },
  dialog: { showMessageBox: mac.confirm },
  shell: { openExternal: mac.open, showItemInFolder: mac.reveal },
  systemPreferences: { getMediaAccessStatus: mac.media, askForMediaAccess: mac.ask },
  desktopCapturer: { getSources: mac.sources }
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: (file: string, args: string[], ...rest: unknown[]) => {
    mac.exec(file, args)
    const callback = rest.at(-1)
    if (typeof callback === 'function') callback(null, { stdout: mac.id })
  }
}))

describe('macOS permission actions', () => {
  const createGuide = () => macPermissionGuide((key: string, ..._args: unknown[]) => key)

  beforeEach(async () => {
    vi.resetAllMocks()
    mac.home = await mkdtemp(join(tmpdir(), 'antumi-mac-'))
    mac.id = BUNDLE_ID
    mac.packaged = true
    mac.media.mockReturnValue('denied')
    mac.directory.mockRejectedValue(Object.assign(new Error(), { code: 'ENOENT' }))
    mac.sources.mockResolvedValue([])
    mac.confirm.mockResolvedValue({ response: 1 })
  })
  afterEach(async () => { await rm(mac.home, { recursive: true, force: true }) })

  it('only requests microphone access on an explicit first request', async () => {
    mac.media.mockReturnValue('not-determined')
    const guide = createGuide()
    await guide.run('manage')
    await guide.run('refresh')
    expect(mac.ask).not.toHaveBeenCalled()
    await guide.run({ action: 'request', key: 'microphone' })
    expect(mac.ask.mock.calls).toEqual([['microphone']])
    expect(mac.sources).not.toHaveBeenCalled()
  })

  it('sends a denied microphone to Settings and resumes once without asking again', async () => {
    const guide = createGuide()
    await guide.run('manage')
    await guide.run({ action: 'request', key: 'microphone' })
    expect(mac.open.mock.calls).toEqual([['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone']])
    expect((await createGuide().run('resume'))?.selected).toBe('microphone')
    expect(await createGuide().run('resume')).toBeNull()
    expect(mac.ask).not.toHaveBeenCalled()
  })

  it('limits a confirmed reset to this bundle and service, then asks without recording frames', async () => {
    const guide = createGuide()
    await guide.run('manage')
    await guide.run({ action: 'reset', key: 'screen' })
    expect(mac.confirm).toHaveBeenCalledWith(expect.objectContaining({ defaultId: 0, cancelId: 0 }))
    expect(mac.exec.mock.calls).toEqual([
      ['/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', '/Applications/Antumi.app/Contents/Info.plist']],
      ['/usr/bin/tccutil', ['reset', 'ScreenCapture', BUNDLE_ID]]
    ])
    expect(mac.sources).toHaveBeenCalledWith(expect.objectContaining({ thumbnailSize: { width: 0, height: 0 } }))
    expect(mac.open).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
  })

  it.each(['development', 'different bundle', 'cancel'] as const)('does not reset in case of %s', async (reason) => {
    mac.packaged = reason !== 'development'
    if (reason === 'different bundle') mac.id = 'another.app'
    if (reason === 'cancel') mac.confirm.mockResolvedValue({ response: 0 })
    const guide = createGuide()
    await guide.run('manage')
    await guide.run({ action: 'reset', key: 'microphone' })
    expect(mac.exec).not.toHaveBeenCalledWith('/usr/bin/tccutil', expect.anything())
    expect(mac.ask).not.toHaveBeenCalled()
    expect(mac.open).not.toHaveBeenCalled()
  })

  it('only confirms disk access after opening and closing the protected directory', async () => {
    const close = vi.fn().mockResolvedValue(undefined)
    mac.directory.mockResolvedValueOnce({ close })
    const guide = createGuide()
    expect((await guide.run('manage'))?.access.disk).toBe('granted')
    expect(mac.directory).toHaveBeenCalledWith('/Library/Application Support/com.apple.TCC', expect.any(Number))
    expect(close).toHaveBeenCalledTimes(1)
    mac.directory.mockRejectedValueOnce(Object.assign(new Error(), { code: 'EPERM' }))
    expect((await guide.run('refresh'))?.access.disk).toBe('blocked')
    expect((await guide.run('refresh'))?.access.disk).toBe('unknown')
    expect(mac.open).not.toHaveBeenCalled()
  })

  it('opens the exact settings panes and keeps an inconclusive disk check unconfirmed', async () => {
    const guide = createGuide()
    await guide.run('manage')
    await guide.run({ action: 'settings', key: 'documents' })
    expect((await guide.run({ action: 'settings', key: 'disk' }))?.access.disk).toBe('unknown')
    expect(mac.reveal.mock.calls).toEqual([['/Applications/Antumi.app']])
    expect(mac.open.mock.calls).toEqual([
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders'],
      ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']
    ])
    expect(mac.exec).not.toHaveBeenCalled()
  })
})
