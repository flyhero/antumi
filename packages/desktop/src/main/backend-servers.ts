import { readFile } from 'node:fs/promises'
import { SavedSshServer } from '../shared/backend-location'
import { isMissingFile, writeSettingsFile } from './settings-file'

// The servers the user added. A plain array, newest first.

// How many can be added; whoever adds one checks, so none is dropped to make room.
export const SAVED_SERVER_LIMIT = 20

// `whole` is false for a file with something in it that could not be read, all of it included: the next
// write must not take that for servers the user removed.
export type SavedServers = { servers: SavedSshServer[]; whole: boolean }

export async function readSavedServers(file: string): Promise<SavedServers> {
  try {
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(raw)) throw new Error('not a list')
    const servers: SavedSshServer[] = []
    const seen = new Set<string>()
    let whole = true
    for (const entry of raw) {
      const parsed = SavedSshServer.safeParse(entry)
      if (!parsed.success) whole = false
      else if (!seen.has(parsed.data.host)) {
        seen.add(parsed.data.host)
        servers.push(parsed.data)
      }
    }
    return { servers, whole }
  } catch (error) {
    if (isMissingFile(error)) return { servers: [], whole: true }
    console.error(`[antumi] ${file} cannot be read; no saved server is shown`, error)
    return { servers: [], whole: false }
  }
}

export const writeSavedServers = (file: string, { servers, whole }: SavedServers): Promise<void> => writeSettingsFile(file, servers, !whole)
