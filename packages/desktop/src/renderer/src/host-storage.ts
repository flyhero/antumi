import { z } from 'zod'
import type { HostKey } from '../../shared/backend-location'
import { perHost } from './hosts'

// What this computer keeps of each host, in localStorage under `antumi.host:<owner>:<name>`. The owner
// is the host's own id once a connection has told it, so a renamed ssh alias finds its values again;
// until then, and for a backend too old to have one, it is the HostKey.

// The id a host last told, and the names still kept under its key: what learning the id moves, without
// looking through storage for them.
const HostRecord = z.object({ id: z.string().optional().catch(undefined), keyed: z.array(z.string()).catch([]) }).catch({ keyed: [] })
const recordKey = (host: HostKey) => `antumi.host-id:${host}`
const itemKey = (owner: string, name: string) => `antumi.host:${owner}:${name}`

// The owner of what was saved before values were kept by host. Its old keys stay as they were: an
// older app installed beside this one reads the same storage. They can go once nobody runs 0.23.4-beta.3
// or before beside a newer one; what readHostItem still finds only there has to be carried over first.
const HEIR = 'antumi.host-heir'

const HOST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

// The host preferences' name (host-preferences.ts).
export const HOST_PREFERENCES_ITEM = 'preferences'

const isRecord = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value)

// What this window heard from the host itself, over what storage says: two backends may take turns
// under one key (a second ANTUMI_HOME, an alias pointed elsewhere), each with a window open.
const learned = perHost((): { id: string | null } => ({ id: null }))

export function readJson(text: string | null): unknown {
  try {
    return JSON.parse(text ?? 'null')
  } catch {
    return null
  }
}

function getItem(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

// What each host keeps under `name`, whether or not it is connected, the owner's of what was saved
// before values were kept by host first: for a value that turned out to be this computer's.
export function savedOfEachHost(name: string): { key: string; value: object }[] {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? '').filter((key) => key.startsWith('antumi.host:') && key.endsWith(`:${name}`))
    const heir = itemKey(getItem(HEIR) ?? '', name)
    return keys.toSorted((a, b) => Number(b === heir) - Number(a === heir)).flatMap((key) => {
      const value = readJson(getItem(key))
      return isRecord(value) ? [{ key, value }] : []
    })
  } catch {
    return []
  }
}

const recordOf = (host: HostKey) => HostRecord.parse(readJson(getItem(recordKey(host))))
const ownerOf = (host: HostKey): string => learned(host).id ?? recordOf(host).id ?? host
// The host's id where one is known, else its key: how something kept on this computer names a host.
export const hostOwner = ownerOf

export const hostItemKey = (host: HostKey, name: string): string => itemKey(ownerOf(host), name)

// Whether a storage event under `key` may change what readHostItem answers for this name.
export const changesHostItem = (key: string | null, host: HostKey, name: string): boolean =>
  key === hostItemKey(host, name) || key === recordKey(host)

export const heirNamed = (): boolean => getItem(HEIR) !== null

// Before any host was named, as before it is certain which one this is, the old values show.
export function isHeir(host: HostKey): boolean {
  const heir = getItem(HEIR)
  return heir === null || heir === ownerOf(host)
}

// Throws where storage is full or blocked, as writeHostItem does.
export function nameHeir(host: HostKey): void {
  localStorage.setItem(HEIR, ownerOf(host))
}

// before: the key it had when there was one host only, which that host reads until it saves its own.
export function readHostItem(host: HostKey, name: string, before?: string): string | null {
  return getItem(hostItemKey(host, name)) ?? (before !== undefined && isHeir(host) ? getItem(before) : null)
}

export function writeHostItem(host: HostKey, name: string, value: string): void {
  const owner = ownerOf(host)
  if (owner === host) {
    const record = recordOf(host)
    if (!record.keyed.includes(name)) localStorage.setItem(recordKey(host), JSON.stringify({ ...record, keyed: [...record.keyed, name] }))
  }
  localStorage.setItem(itemKey(owner, name), value)
}

// The connected host told its id: what was kept under its key moves there. Copied, then named, then
// removed, so another window never finds neither. Where the id has values already (the same machine
// under another alias), `mergeable` ones are joined field by field, the key's being the later write,
// and any other stays the id's.
export function learnOwner(host: HostKey, id: string, mergeable: readonly string[]): void {
  if (!HOST_ID.test(id) || learned(host).id === id) return
  const record = recordOf(host)
  try {
    for (const name of record.keyed) {
      const moving = getItem(itemKey(host, name))
      if (moving === null) continue
      const kept = getItem(itemKey(id, name))
      const [under, over] = [readJson(kept), readJson(moving)]
      if (kept === null) localStorage.setItem(itemKey(id, name), moving)
      else if (mergeable.includes(name) && isRecord(under) && isRecord(over)) localStorage.setItem(itemKey(id, name), JSON.stringify({ ...under, ...over }))
    }
    if (getItem(HEIR) === host) localStorage.setItem(HEIR, id)
    if (record.id !== id || record.keyed.length > 0) localStorage.setItem(recordKey(host), JSON.stringify({ id }))
    for (const name of record.keyed) localStorage.removeItem(itemKey(host, name))
  } catch {
    // Storage full or blocked: they stay under the key, and move at a later connection.
    if (record.id === undefined) return
  }
  learned(host).id = id
}
