import type { HostKey } from '../../shared/backend-location'
import type { CoreState } from './host-store'
import { coreOf } from './hosts'

// Main says a host is up before this window is connected to it and has read what it has: right after
// a start, a form set to it then would find no agents there and have nowhere to put an image.

const REACHED_MS = 15_000
const READ_MS = 5_000

const reached = (s: CoreState) => s.rpc !== null
const read = (s: CoreState) => s.rpc === null || ((s.environment !== null || s.environmentLoadFailed || !s.rpc.features.includes('environment')) && !s.agentProfilesUnavailable)

function until(host: HostKey, done: (state: CoreState) => boolean, ms: number): Promise<void> {
  const store = coreOf(host)
  if (done(store.getState())) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      off()
      resolve()
    }
    const timer = setTimeout(finish, ms)
    const off = store.subscribe((state) => { if (done(state)) finish() })
  })
}

// Resolves once each can be asked and has said which agents it has, or is not going to in time: what
// is asked of it next says so then.
export async function hostsReady(...hosts: HostKey[]): Promise<void> {
  await Promise.all(hosts.map(async (host) => {
    await until(host, reached, REACHED_MS)
    await until(host, read, READ_MS)
  }))
}
