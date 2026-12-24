import { createHash } from 'node:crypto'
import type { HostKey } from '../../shared/backend-location'
import type { DownloadMirror } from './browser-downloads'

// The session every machine's tabs used to share. Its sign-ins outlive the app, apart from the app's
// own UI's; whose it is now is on record (browser-partitions.ts).
export const SHARED_PARTITION = 'persist:antumi-browser'

// A machine whose core uses the built-in browser: its tabs have a session, a way out and a place
// for downloads of their own (docs/REMOTE.md 内置浏览器).
export type BrowserMachine = {
  host: HostKey
  // What that core calls its machine, null for one too old to say.
  hostId(): Promise<string | null>
  // Where its tabs go out, so a page reaches what that machine does, its localhost included; null
  // for this machine's own way out.
  proxy: string | null
  // Puts a finished download where core there reads it; null where that is this machine.
  mirror: DownloadMirror | null
}

// Where a machine's core finds the host, with the token that is that machine's alone.
export type BrowserEntry = { port: number; token: string }

const HOST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

// An id is another machine's word and becomes part of a folder's name, so nothing else is taken as one.
export function validHostId(id: string | null): string | null {
  const folded = id?.toLowerCase()
  return folded && HOST_ID.test(folded) ? folded : null
}

// The name of a new session for a machine's tabs. Chromium's proxy is per session and its SOCKS5 has
// no authentication, so a way out of its own takes a session of its own. By the machine's id, which
// survives a renamed ssh alias; by the place it is reached at without one.
export function machinePartition(host: HostKey, hostId: string | null): string {
  return `${SHARED_PARTITION}-${validHostId(hostId) ?? `at-${createHash('sha256').update(host).digest('hex').slice(0, 32)}`}`
}

export const PLUGIN_PARTITION = 'persist:antumi-plugin-'

// The session of a plugin's sign-in, by the machine whose core runs the plugin: `key` comes from the
// plugin's folder there, and two machines may have the same path, or another plugin at it. The machine
// with the shared partition keeps the names from before there were several, and the sign-ins in them;
// another's carry what sets its own partition apart, which is on record and so never changes.
export function pluginPartition(key: string, ofMachine: string): string {
  return `${PLUGIN_PARTITION}${key}${ofMachine.slice(SHARED_PARTITION.length)}`
}
