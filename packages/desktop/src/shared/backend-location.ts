import { z } from 'zod'

const SSH_DESTINATION = /^[^-\s][^\s]*$/

// Where the app's backend (daemon and core) runs: on this machine, inside a WSL distro, or on a
// server reached over SSH, with the app as its client (docs/WSL.md, docs/REMOTE.md). Each place is a
// host, switched on and off in Settings; the app is connected to all that are on.
export const BackendLocation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }),
  z.object({ kind: z.literal('wsl'), distro: z.string().min(1).max(200) }),
  // What ssh takes as the destination: `user@host` or an alias of ~/.ssh/config. The flag is the
  // user accepting a data home on a shared filesystem for this one server (docs/REMOTE.md).
  z.object({
    kind: z.literal('ssh'),
    host: z.string().min(1).max(255).regex(SSH_DESTINATION),
    allowSharedStorage: z.boolean().optional()
  })
])
export type BackendLocation = z.infer<typeof BackendLocation>

// One place a backend runs, as main and the renderer name it at run time. It comes from the location
// alone, so it is there before any connection, and a consent given later does not change it.
export type HostKey = 'local' | `wsl:${string}` | `ssh:${string}`

export function hostKey(location: BackendLocation): HostKey {
  switch (location.kind) {
    case 'local': return 'local'
    case 'wsl': return `wsl:${location.distro}`
    case 'ssh': return `ssh:${location.host}`
  }
}

// The place a key names; null for what is no key, as a window may send.
export function hostLocation(key: unknown): BackendLocation | null {
  if (key === 'local') return { kind: 'local' }
  const [, kind, name] = (typeof key === 'string' && /^(wsl|ssh):(.+)$/s.exec(key)) || []
  const parsed = BackendLocation.safeParse(kind === 'wsl' ? { kind, distro: name } : { kind, host: name })
  return parsed.success ? parsed.data : null
}

export const HostKey = z.custom<HostKey>((key) => hostLocation(key) !== null)

// A server the user added, with the shared-storage consent given for it.
export const SavedSshServer = z.object({
  host: z.string().min(1).max(255).regex(SSH_DESTINATION),
  // What the user calls it, in place of the ssh destination.
  name: z.string().trim().max(60).optional(),
  allowSharedStorage: z.boolean().optional()
})
export type SavedSshServer = z.infer<typeof SavedSshServer>

// The renderer asking main to connect to a host, or to let go of it.
export const HostSwitch = z.object({ host: HostKey, on: z.boolean() })
export type HostSwitch = z.infer<typeof HostSwitch>

// The renderer asking main to add a server, which switches it on, and to change one it has: a name
// left out is kept, an empty one taken away.
export const NewServer = SavedSshServer.pick({ host: true, name: true })
export type NewServer = z.infer<typeof NewServer>
export const ServerEdit = SavedSshServer.omit({ host: true }).extend({ key: HostKey })
export type ServerEdit = z.infer<typeof ServerEdit>

// What came of a change to the hosts. `last` is the only one switched on, which stays; `full` is no
// room for another server; `unavailable` a place this app cannot connect to.
export const HostChange = z.enum(['done', 'last', 'full', 'unavailable', 'failed'])
export type HostChange = z.infer<typeof HostChange>

// Why a backend on another Linux machine did not start, whichever reaches it: what that machine
// lacks, or what went wrong putting the backend there.
export const LinuxBackendProblem = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('arch'), arch: z.string() }),
  z.object({ kind: z.literal('login-environment') }),
  z.object({ kind: z.literal('node-missing') }),
  z.object({ kind: z.literal('node-old'), version: z.string(), path: z.string() }),
  // No Node new enough there, and the one Antumi installs could not be put there either.
  z.object({ kind: z.literal('node-download'), detail: z.string() }),
  z.object({ kind: z.literal('install'), detail: z.string() }),
  // node-pty does not load there; `detail` is why, ptyNeedsNewerLibc() tells whose problem it is.
  z.object({ kind: z.literal('pty'), detail: z.string() }),
  z.object({ kind: z.literal('start'), detail: z.string() })
])
export type LinuxBackendProblem = z.infer<typeof LinuxBackendProblem>

// node-pty's binding asks for a newer glibc or libstdc++ than the machine has: the one way it fails
// that the machine's owner fixes, by upgrading. Any other way is the package's.
export const ptyNeedsNewerLibc = (detail: string) => /version `(?:GLIBC|GLIBCXX|CXXABI)_[\d.]+' not found/.test(detail)

// Why a backend in WSL did not start, for the renderer to say what to do about it.
export const WslBackendProblem = z.discriminatedUnion('kind', [
  // No wsl.exe, so no WSL on this machine.
  z.object({ kind: z.literal('wsl-unavailable') }),
  // wsl.exe would not say: nothing is known, least of all that the distro is gone.
  z.object({ kind: z.literal('wsl-unknown'), detail: z.string() }),
  z.object({ kind: z.literal('distro-missing'), distro: z.string() }),
  z.object({ kind: z.literal('distro-wsl1'), distro: z.string() }),
  ...LinuxBackendProblem.options
])
export type WslBackendProblem = z.infer<typeof WslBackendProblem>

// The old key of a server whose key changed, as ssh has it on record: under which name, null where ssh
// did not say, and in which file, null for the usual one.
export const ChangedHostKey = z.object({ name: z.string().nullable(), file: z.string().nullable() })
export type ChangedHostKey = z.infer<typeof ChangedHostKey>

// Why a backend on an SSH host did not start.
export const SshBackendProblem = z.discriminatedUnion('kind', [
  // No ssh client on this machine.
  z.object({ kind: z.literal('ssh-unavailable') }),
  // The host's key is unknown, which the user checks in a terminal once, or `changed`, which ssh accepts
  // nowhere until the old one is removed.
  z.object({ kind: z.literal('ssh-host-key'), detail: z.string(), changed: ChangedHostKey.optional() }),
  // No key ssh could log in with and no prompt to ask for one.
  z.object({ kind: z.literal('ssh-auth'), detail: z.string() }),
  z.object({ kind: z.literal('ssh-unreachable'), detail: z.string() }),
  z.object({ kind: z.literal('ssh-shared-storage'), filesystem: z.string() }),
  z.object({ kind: z.literal('os'), os: z.string() }),
  // systemd kills a user's processes when their last session ends, and this user does not linger:
  // the backend would go with the connection.
  z.object({ kind: z.literal('linger') }),
  ...LinuxBackendProblem.options
])
export type SshBackendProblem = z.infer<typeof SshBackendProblem>

const SshStartupStage = z.enum(['probe', 'node', 'managed-node', 'local-node', 'send-node', 'backend', 'install', 'core', 'tunnel', 'connect'])
export type SshStartupStage = z.infer<typeof SshStartupStage>
const SshStartupStep = z.object({ stage: SshStartupStage, at: z.number() })

export const SshStartupProgress = z.object({
  host: z.string(),
  steps: z.tuple([SshStartupStep]).rest(SshStartupStep),
  failure: z.object({ problem: SshBackendProblem, at: z.number() }).nullable(),
  tunnelError: z.string().nullable()
})
export type SshStartupProgress = z.infer<typeof SshStartupProgress>

export const BackendProblem = z.union([WslBackendProblem, SshBackendProblem])
export type BackendProblem = z.infer<typeof BackendProblem>

// Whether a backend that was up and could not be brought back over this stays away until the user does
// something. A network that is down, or a step cut short by one, may pass by itself.
export function needsTheUser({ kind }: BackendProblem): boolean {
  switch (kind) {
    case 'ssh-unreachable':
    case 'wsl-unknown':
    case 'login-environment':
    case 'node-download':
    case 'install':
    case 'start':
      return false
    default:
      return true
  }
}

// Where a backend runs that is not on this machine.
export const RemoteBackend = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('wsl'), distro: z.string() }),
  z.object({ kind: z.literal('ssh'), host: z.string() })
])
export type RemoteBackend = z.infer<typeof RemoteBackend>

// What the renderer knows of where the backend runs: the place, null for this machine, and whether
// this machine reaches its files by a path (here, or a distro's through \\wsl.localhost) or only
// through the backend (a server), which decides the folder dialog, Finder and dropped files.
export const BackendAccess = z.object({ where: RemoteBackend.nullable(), filesHere: z.boolean() })
export type BackendAccess = z.infer<typeof BackendAccess>

// Not connected; being installed, started or reached; answering; up before and out of reach now, while
// it is reached for again; or not started, with `problem` saying why.
export const HostState = z.enum(['off', 'starting', 'up', 'interrupted', 'failed'])
export type HostState = z.infer<typeof HostState>

// A host the app can be connected to, switched on or not, as main tells of it.
export const ConnectedHost = z.object({
  key: HostKey,
  location: BackendLocation,
  // What the user calls it; null where they named nothing.
  name: z.string().nullable(),
  // Whether the user has it switched on, connected or not.
  on: z.boolean(),
  state: HostState,
  problem: BackendProblem.nullable(),
  // Null until its backend is reached.
  access: BackendAccess.nullable(),
  // While it is interrupted: what the last attempt to reach it again said, once one has failed.
  interruption: z.string().optional(),
  // The version of its backend, once it has said.
  version: z.string().nullable(),
  // A server's backend newer than this app, kept for the other computers using it.
  newer: z.boolean(),
  // Which side is to be updated before the two can talk.
  mismatch: z.enum(['app', 'backend']).nullable(),
  // What wsl.exe says of a distro; null for one it has not listed, and for any other place.
  distro: z.object({ version: z.union([z.literal(1), z.literal(2)]), isDefault: z.boolean() }).nullable(),
  // The host connected before it that is the same computer, by what its core says; this one is on and
  // not connected then, and takes over once that one is off. Left out for a computer of its own.
  sameAs: HostKey.optional(),
  // Why its agents have no built-in browser though it is connected; left out where nothing is wrong.
  browserProblem: z.string().optional()
})
export type ConnectedHost = z.infer<typeof ConnectedHost>

// How far one server's startup has got, and which host that is.
export const HostStartup = z.object({ host: HostKey, progress: SshStartupProgress })
export type HostStartup = z.infer<typeof HostStartup>

// Where this app can connect to a backend besides this machine.
export const HostPlaces = z.object({
  // Installed, carrying the archives, with an ssh client.
  ssh: z.boolean(),
  // Windows only, installed, carrying the archive; `unlisted` where wsl.exe would not say which distros there are.
  wsl: z.enum(['no', 'listed', 'unlisted'])
})
export type HostPlaces = z.infer<typeof HostPlaces>
