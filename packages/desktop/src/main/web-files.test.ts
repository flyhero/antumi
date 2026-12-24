import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackendFilePut, PutArea } from './linux-backend/backend-elsewhere'
import { putWebFiles, rendererFolder } from './web-files'

let folder = ''
beforeEach(async () => { folder = await mkdtemp(path.join(tmpdir(), 'antumi-web-files-')) })
afterEach(() => rm(folder, { recursive: true, force: true }))

const reach = { read: async () => ({ kind: 'missing' as const }), isDirectory: async () => null, editors: [], editorUrl: () => null }
const ssh = { where: { kind: 'ssh' as const, host: 'me@server' }, filesHere: false }
const wsl = { where: { kind: 'wsl' as const, distro: 'Ubuntu' }, filesHere: true }

describe('interface files for a backend elsewhere', () => {
  it('are beside the asar in a packaged app', () => {
    expect(rendererFolder({ packaged: true, resources: '/App/Resources', main: '/App/Resources/app.asar/out/main' })).toBe(path.join('/App/Resources', 'renderer'))
    expect(rendererFolder({ packaged: false, resources: '/x', main: '/repo/out/main' })).toBe(path.join('/repo', 'out', 'renderer'))
  })

  it('go to a server, are named for WSL, and stay put for this machine', async () => {
    await writeFile(path.join(folder, 'web-build.json'), '{}')
    const put = vi.fn(async (_local: string, _area: PutArea): Promise<BackendFilePut> => ({ kind: 'ok', path: '/home/me/.antumi/web-files/1/renderer' }))
    expect(await putWebFiles({ access: () => ssh, files: () => ({ ...reach, put }), toBackendPath: () => null }, 'ssh:me@server', folder)).toEqual({ kind: 'ok', path: '/home/me/.antumi/web-files/1/renderer' })
    expect(put).toHaveBeenCalledWith(folder, 'web-files')
    expect(await putWebFiles({ access: () => wsl, files: () => null, toBackendPath: () => '/mnt/c/renderer' }, 'wsl:Ubuntu', folder)).toEqual({ kind: 'ok', path: '/mnt/c/renderer' })
    expect(await putWebFiles({ access: () => ({ where: null, filesHere: true }), files: () => null, toBackendPath: (_host, local) => local }, 'local', folder)).toBeNull()
    expect(put).toHaveBeenCalledTimes(1)
  })

  it('sends nothing before the interface has been built', async () => {
    const put = vi.fn()
    expect(await putWebFiles({ access: () => ssh, files: () => ({ ...reach, put }), toBackendPath: () => null }, 'ssh:me@server', folder)).toMatchObject({ kind: 'failed' })
    expect(put).not.toHaveBeenCalled()
  })
})
