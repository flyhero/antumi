import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bundledRemoteBackend, remotePlatform, remoteSystem } from './bundled-archive'

describe('remote platform', () => {
  it('names the archive a Linux server or a Mac takes from what uname says', () => {
    expect(remoteSystem('Linux')).toBe('linux')
    expect(remoteSystem('Darwin')).toBe('darwin')
    expect(remoteSystem('FreeBSD')).toBeNull()
    expect(remoteSystem('MINGW64_NT-10.0')).toBeNull()
    expect(remotePlatform('linux', 'x86_64')).toBe('linux-x64')
    expect(remotePlatform('linux', 'aarch64')).toBe('linux-arm64')
    expect(remotePlatform('darwin', 'arm64')).toBe('darwin-arm64')
    expect(remotePlatform('darwin', 'x86_64')).toBe('darwin-x64')
    expect(remotePlatform('linux', 'armv7l')).toBeNull()
  })
})

describe('bundledRemoteBackend', () => {
  it('reads the manifest of that system and architecture only', async () => {
    const resources = mkdtempSync(join(tmpdir(), 'antumi-archives-'))
    const folder = join(resources, 'linux-backend')
    mkdirSync(folder)
    const sha256 = 'b'.repeat(64)
    writeFileSync(join(folder, 'backend-darwin-arm64.json'), JSON.stringify({ file: 'backend-darwin-arm64.tar.gz', sha256 }))
    writeFileSync(join(folder, 'backend-linux-x64.json'), JSON.stringify({ file: 'backend-linux-x64.tar.gz', sha256: 'not a hash' }))
    expect(await bundledRemoteBackend(resources, 'darwin-arm64')).toEqual({ file: join(folder, 'backend-darwin-arm64.tar.gz'), sha256 })
    expect(await bundledRemoteBackend(folder, 'darwin-arm64', '')).toEqual({ file: join(folder, 'backend-darwin-arm64.tar.gz'), sha256 })
    expect(await bundledRemoteBackend(resources, 'darwin-x64')).toBeNull()
    expect(await bundledRemoteBackend(resources, 'linux-x64')).toBeNull()
  })
})
