import { z } from 'zod'
import { create } from 'zustand'
import { HostKey } from '../../shared/backend-location'
import { hostOwner, readJson } from './host-storage'

// Which host new conversations, tasks and group chats start on, as kept on this computer: the one the
// user settled on in 运行位置, and the one something was last created on. Named by the host's own id
// once it has told it, so a server reached by another address is found again.
const SavedHost = z.object({ key: HostKey, id: z.string().optional().catch(undefined) })
type SavedHost = z.infer<typeof SavedHost>
const NewWorkHosts = z.object({
  // Null: automatic.
  settled: SavedHost.nullable().catch(null),
  last: SavedHost.nullable().catch(null)
})
type NewWorkHosts = z.infer<typeof NewWorkHosts>

const STORAGE_KEY = 'antumi.new-work-host'

function read(): NewWorkHosts {
  try {
    const parsed = NewWorkHosts.safeParse(readJson(localStorage.getItem(STORAGE_KEY)))
    return parsed.success ? parsed.data : { settled: null, last: null }
  } catch {
    return { settled: null, last: null }
  }
}

export const useNewWorkHosts = create<NewWorkHosts>()(() => read())

function save(change: Partial<NewWorkHosts>): void {
  // Another window may have written the other of the two.
  const next = { ...read(), ...change }
  useNewWorkHosts.setState(next)
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Storage full or blocked: it holds for this session.
  }
}

function saved(host: HostKey): SavedHost {
  const owner = hostOwner(host)
  return owner === host ? { key: host } : { key: host, id: owner }
}

export function settleNewWorkHost(host: HostKey | null): void {
  save({ settled: host && saved(host) })
}

export function createdOn(host: HostKey): void {
  const { last } = useNewWorkHosts.getState()
  const next = saved(host)
  if (last?.key !== next.key || last.id !== next.id) save({ last: next })
}

// The one of these hosts that was saved: by its id where both are known, else by its key.
export function findSavedHost(wanted: SavedHost | null, hosts: readonly HostKey[]): HostKey | null {
  if (!wanted) return null
  const { id, key } = wanted
  return (id === undefined ? undefined : hosts.find((host) => hostOwner(host) === id))
    ?? hosts.find((host) => host === key && (id === undefined || hostOwner(host) === host)) ?? null
}

// Another window settled on one, or created something.
export function followNewWorkHost(): () => void {
  const onStorage = (event: StorageEvent) => { if (event.key === STORAGE_KEY) useNewWorkHosts.setState(read()) }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
