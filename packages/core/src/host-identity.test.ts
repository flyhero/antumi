import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hostName, keepHostId } from './host-identity'

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

describe('keepHostId', () => {
  let home: string
  let file: string
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'antumi-host-id-'))
    file = path.join(home, 'host-id')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  it('makes an id once and answers the same one after that', async () => {
    const id = await keepHostId(file)
    expect(id).toMatch(UUID)
    expect(readFileSync(file, 'utf8')).toBe(`${id}\n`)
    expect(await keepHostId(file)).toBe(id)
    expect(readdirSync(home)).toEqual(['host-id'])
  })

  it('gives a home whose file was deleted a new id', async () => {
    const id = await keepHostId(file)
    rmSync(file)
    expect(await keepHostId(file)).not.toBe(id)
  })

  it('agrees on one id when several start on a new home at once', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => keepHostId(file)))
    expect(new Set(ids)).toEqual(new Set([readFileSync(file, 'utf8').trim()]))
    expect(readdirSync(home)).toEqual(['host-id'])
  })

  it.each(['', 'not an id\n', '{"id":1}'])('replaces a file that holds no id (%j)', async (text) => {
    writeFileSync(file, text)
    const id = await keepHostId(file)
    expect(id).toMatch(UUID)
    expect(await keepHostId(file)).toBe(id)
    expect(readdirSync(home)).toEqual(['host-id'])
  })

  it('goes without an id rather than failing when none can be kept', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    mkdirSync(path.join(file, 'in the way'), { recursive: true })
    expect(await keepHostId(file)).toBeUndefined()
    expect(logged).toHaveBeenCalledOnce()
    expect(readdirSync(home)).toEqual(['host-id'])
  })
})

describe('hostName', () => {
  it('drops the .local macOS adds, and nothing else', () => {
    expect(hostName('Studio.local')).toBe('Studio')
    expect(hostName('build.example.com')).toBe('build.example.com')
    expect(hostName('local')).toBe('local')
  })

  it('is bounded', () => {
    expect(hostName('a'.repeat(500))).toHaveLength(100)
  })
})
