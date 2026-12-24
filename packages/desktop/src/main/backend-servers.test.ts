import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readSavedServers, writeSavedServers } from './backend-servers'

const dirs: string[] = []

async function file(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'antumi-servers-'))
  dirs.push(dir)
  return join(dir, 'backend-servers.json')
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('saved servers', () => {
  it('tells a missing file from one that cannot be read, or not all of it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await readSavedServers(await file())).toEqual({ servers: [], whole: true })
    for (const [text, servers] of [['{not json', []], ['{"servers":[]}', []], ['[{"host":"ok"},{"host":7}]', [{ host: 'ok' }]]] as const) {
      const path = await file()
      await writeFile(path, text)
      expect(await readSavedServers(path)).toEqual({ servers, whole: false })
    }
  })

  it('moves aside what could not be read before writing in its place', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const path = await file()
    await writeFile(path, '{not json')
    await writeSavedServers(path, { servers: [{ host: 'new' }], whole: false })
    expect(await readSavedServers(path)).toEqual({ servers: [{ host: 'new' }], whole: true })
    const kept = (await readdir(dirname(path))).filter((name) => name.includes('.unreadable-'))
    expect(kept).toHaveLength(1)
    expect(await readFile(join(dirname(path), kept[0] ?? ''), 'utf8')).toBe('{not json')
  })

  it('keeps the destination and its shared-storage consent', async () => {
    const path = await file()
    const servers = [{ host: 'dev@box', allowSharedStorage: true }, { host: 'work-alias' }]
    await writeSavedServers(path, { servers, whole: true })
    expect(await readSavedServers(path)).toEqual({ servers, whole: true })
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(servers)
  })

  it('keeps the name the user gave a server', async () => {
    const path = await file()
    const servers = [{ host: 'dev@box', name: '生产机', allowSharedStorage: true }, { host: 'other@box' }]
    await writeSavedServers(path, { servers, whole: true })
    expect(await readSavedServers(path)).toEqual({ servers, whole: true })
  })

  it('drops entries ssh cannot take', async () => {
    const path = await file()
    await writeFile(path, JSON.stringify([{ host: 'ok' }, { host: 'ok', allowSharedStorage: true }, { host: '-option' }, { host: 'two words' }]))
    expect(await readSavedServers(path)).toEqual({ servers: [{ host: 'ok' }], whole: false })
  })
})
