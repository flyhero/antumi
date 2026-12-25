import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { hostLocation, type HostKey } from '../shared/backend-location'
import { isMissingFile, writeSettingsFile } from './settings-file'

// Which hosts the user has switched on, beside the app's other preferences: it decides which cores
// there are to ask, so it cannot be one of core's own settings.

const Switches = z.object({ on: z.array(z.unknown()) })

const isHostKey = (key: unknown): key is HostKey => hostLocation(key) !== null

// `absent` before the first change to them; `unreadable` for a file that names no host, which is left
// as it is until the user changes one, and then moved aside.
export async function readHostSwitches(file: string): Promise<HostKey[] | 'absent' | 'unreadable'> {
  try {
    const on = Switches.parse(JSON.parse(await readFile(file, 'utf8'))).on.filter(isHostKey)
    if (on.length) return [...new Set(on)]
    console.error(`[antumi] ${file} names no host; connecting to this machine only`)
  } catch (error) {
    if (isMissingFile(error)) return 'absent'
    console.error(`[antumi] ${file} cannot be read; connecting to this machine only`, error)
  }
  return 'unreadable'
}

export const writeHostSwitches = (file: string, on: readonly HostKey[], unreadable: boolean): Promise<void> => writeSettingsFile(file, { on }, unreadable)
