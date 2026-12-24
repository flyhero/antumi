import { randomBytes, randomUUID } from 'node:crypto'
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { z } from 'zod'

const HostId = z.string().trim().pipe(z.string().uuid())
const HOST_NAME_LIMIT = 100

// What people call this machine. Asked each time: macOS renames itself from one network to another.
export function hostName(name: string = hostname()): string {
  return name.replace(/\.local$/i, '').slice(0, HOST_NAME_LIMIT)
}

// Which machine this data home is, for a client connected to several. Made once and kept in a file of
// its own, so that a copied machine image gets a new one by deleting it and restarting the backend.
// undefined when it could not be kept: an id that changes every start would name a new machine each time.
export async function keepHostId(file: string): Promise<string | undefined> {
  try {
    return await read(file) ?? await create(file)
  } catch (error) {
    console.error('[antumi-core] keeping the host id failed:', error)
    return undefined
  }
}

async function read(file: string): Promise<string | undefined> {
  const text = await readFile(file, 'utf8').catch(() => '')
  return HostId.safeParse(text).data
}

async function create(file: string): Promise<string> {
  const id = randomUUID()
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, `${id}\n`, { mode: 0o600, flush: true })
    try {
      // Whole or not there, and unlike a rename it never takes another core's place.
      await link(tmp, file)
      return id
    } catch {
      // Another core made one first. Otherwise what is there is no id, or the disk has no hard
      // links (exFAT, HarmonyOS PC's home).
      const winner = await read(file)
      if (winner) return winner
      await rename(tmp, file)
      return await read(file) ?? id
    }
  } finally {
    await rm(tmp, { force: true })
  }
}
