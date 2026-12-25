import { join } from 'node:path'
import { compareVersions, PROTOCOL_VERSION, type CoreEndpoint } from '@antumi/protocol'
import { sshControlDir } from '@antumi/protocol/node'
import { readBackendLocation, writeBackendLocation } from '../../../desktop/src/main/backend-location'
import { readSavedServers, SAVED_SERVER_LIMIT, writeSavedServers } from '../../../desktop/src/main/backend-servers'
import type { BackendFiles } from '../../../desktop/src/main/linux-backend/backend-elsewhere'
import { bundledRemoteBackend, REMOTE_PLATFORMS, type RemotePlatform } from '../../../desktop/src/main/linux-backend/bundled-archive'
import type { LinuxBackendArchive } from '../../../desktop/src/main/linux-backend/linux-backend'
import { fetchNodeInto } from '../../../desktop/src/main/linux-backend/managed-node'
import { nodeSshHost, sshExecutable } from '../../../desktop/src/main/ssh/ssh-command'
import { SshSession } from '../../../desktop/src/main/ssh/ssh-session'
import {
  hostKey,
  hostLocation,
  type BackendAccess,
  type BackendLocation,
  type ConnectedHost,
  type HostChange,
  type HostKey,
  type HostPlaces,
  type NewServer,
  type RemoteBackend,
  type SavedSshServer,
  type ServerEdit,
  type SshBackendProblem
} from '../../../desktop/src/shared/backend-location'

// Where the host's backend runs: this machine's, or a server's over SSH (docs/REMOTE.md), the
// user's choice read at start and switched live from the settings page. A choice that will not
// start falls back to this machine's, saying why; the fallback answers through the same tunnel
// rules as the desktop app's (app-backend.ts there), minus what the shell has no part in. The desktop
// is on several hosts at once; here there is one at a time, so switching another on moves there.

// The remote session the host talks through, as the supervisor needs it; the real one is
// ssh-session's, tests stand theirs in.
export interface RemoteSession {
  readonly where: RemoteBackend
  start(): Promise<SshBackendProblem | null>
  endpoint(): Promise<CoreEndpoint | null>
  files(): BackendFiles | null
  stop(): void
}

export type HostBackendOptions = {
  version: string
  // The antumi home (~/.antumi), where the choice and the servers are kept.
  home: string
  // Where the local backend's programs run from; the remote backend's archives sit beside it.
  backendDir: string
  // Starts (or adopts) this machine's backend and waits for core to answer.
  startLocal(): Promise<CoreEndpoint>
  // Builds the session for a chosen server; tests stand theirs in.
  makeSession?(destination: string, allowSharedStorage: boolean): RemoteSession
  // The system's ssh by its absolute path, or null without one; tests stand theirs in.
  sshClient?(): string | null
  log?(line: string): void
}

// A move of the remote endpoint the host must publish again; the poll finds it within this.
const POLL_MS = 2000

const sameEndpoint = (a: CoreEndpoint, b: CoreEndpoint): boolean => a.port === b.port && a.token === b.token

export class HostBackend {
  private readonly options: HostBackendOptions
  private chosen: BackendLocation = { kind: 'local' }
  private servers: SavedSshServer[] = []
  // Whether the file says more than was understood of it, which is then kept beside the one written.
  private serversWhole = true
  private session: RemoteSession | null = null
  private local: CoreEndpoint | null = null
  private problem: SshBackendProblem | null = null
  private begun: Promise<void> | null = null
  private serversLoaded = false
  private switching = false
  private last: CoreEndpoint | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(options: HostBackendOptions) {
    this.options = options
  }

  private get locationFile(): string {
    return join(this.options.home, 'backend.json')
  }

  private get serversFile(): string {
    return join(this.options.home, 'servers.json')
  }

  // The archive a server of this architecture takes, where the runtime carries it; null without.
  private async archive(platform: RemotePlatform): Promise<LinuxBackendArchive | null> {
    return bundledRemoteBackend(join(this.options.backendDir, '..'), platform)
  }

  private async begin(): Promise<void> {
    await this.loadServers()
    this.chosen = await readBackendLocation(this.locationFile)
    if (this.chosen.kind !== 'ssh') return
    const session = this.makeSession(this.chosen.host, this.chosen.allowSharedStorage === true)
    const problem = await session.start()
    if (problem === null) {
      const endpoint = await session.endpoint()
      if (endpoint !== null) {
        this.session = session
        this.last = endpoint
        return
      }
      session.stop()
      this.problem = { kind: 'start', detail: 'core did not answer' }
      return
    }
    this.problem = problem
    session.stop()
    this.options.log?.(`[antumi] the backend on ${this.chosen.host} did not start: ${JSON.stringify(problem)}`)
  }

  private makeSession(destination: string, allowSharedStorage: boolean): RemoteSession {
    if (this.options.makeSession !== undefined) return this.options.makeSession(destination, allowSharedStorage)
    return new SshSession({
      destination,
      version: this.options.version,
      archive: (platform) => this.archive(platform),
      host: nodeSshHost(sshControlDir(this.options.home)),
      fetchNode: fetchNodeInto(join(this.options.home, 'cache', 'node')),
      allowSharedStorage,
      ...(this.options.log !== undefined ? { log: this.options.log } : {}),
      report: (stage) => this.options.log?.(`[antumi] ${destination}: ${stage}`)
    })
  }

  // The core the host should publish now: the chosen server's once it answers, this machine's
  // otherwise. A session that went (the server rebooted) answers null only until it is back, so
  // the endpoint it last had keeps being published and the poll names the new one when it returns;
  // this machine's is started only where no session was left.
  async endpoint(): Promise<CoreEndpoint> {
    await (this.begun ??= this.begin())
    if (this.session !== null) {
      const endpoint = await this.session.endpoint()
      if (endpoint !== null) {
        this.last = endpoint
        return endpoint
      }
      if (this.last !== null) return this.last
    }
    this.local ??= await this.options.startLocal()
    return this.local
  }

  // Where the backend runs when not this machine, for the handshake to say.
  remote(): { kind: 'ssh'; host: string } | null {
    const session = this.session
    if (session === null) return null
    return session.where.kind === 'ssh' ? session.where : null
  }

  // Tells of endpoint moves, found by polling the session; the local backend's never move while
  // the host lives. Returns what stops the polling.
  watch(onChange: (endpoint: CoreEndpoint) => void): () => void {
    this.timer ??= setInterval(() => {
      void this.tick(onChange).catch(() => {})
    }, POLL_MS)
    return () => {
      if (this.timer === null) return
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async tick(onChange: (endpoint: CoreEndpoint) => void): Promise<void> {
    if (this.switching || this.session === null) return
    const endpoint = await this.session.endpoint()
    if (endpoint === null || (this.last !== null && sameEndpoint(this.last, endpoint))) return
    this.last = endpoint
    onChange(endpoint)
  }

  // This machine and the servers, as the desktop's settings page lists them: the one the backend runs on
  // is on, and one chosen that did not start says why.
  async hosts(): Promise<ConnectedHost[]> {
    await (this.begun ??= this.begin())
    const servers = this.servers.map(({ host }): HostKey => `ssh:${host}`)
    const chosen = hostKey(this.chosen)
    const running = this.runningKey()
    const keys = new Set<HostKey>(['local', ...servers, ...[chosen, running].filter((key) => key.startsWith('ssh:'))])
    return Promise.all([...keys].map(async (key): Promise<ConnectedHost> => {
      const on = key === running
      const problem = !on && key === chosen ? this.problem : null
      const core = on ? this.last ?? this.local : null
      const place: BackendLocation = key === chosen ? this.chosen : hostLocation(key) ?? { kind: 'local' }
      const server = place.kind === 'ssh' ? this.servers.find(({ host }) => host === place.host) : undefined
      return {
        key,
        location: place.kind === 'ssh' && server?.allowSharedStorage === true ? { ...place, allowSharedStorage: true } : place,
        name: server?.name ?? null,
        on,
        state: on ? 'up' : problem !== null ? 'failed' : 'off',
        problem,
        access: on ? await this.access() : null,
        version: core?.version ?? null,
        newer: key !== 'local' && core?.version !== undefined && compareVersions(core.version, this.options.version) > 0,
        mismatch: core === null || core.protocolVersion === PROTOCOL_VERSION ? null : core.protocolVersion > PROTOCOL_VERSION ? 'app' : 'backend',
        distro: null
      }
    }))
  }

  private runningKey(): HostKey {
    const remote = this.remote()
    return remote === null ? 'local' : `ssh:${remote.host}`
  }

  async places(): Promise<HostPlaces> {
    return { ssh: await this.sshSupported(), wsl: 'no' }
  }

  private async sshSupported(): Promise<boolean> {
    const client = this.options.sshClient !== undefined ? this.options.sshClient() : sshExecutable(nodeSshHost(null))
    if (client === null) return false
    return (await Promise.all(REMOTE_PLATFORMS.map((platform) => this.archive(platform)))).some((archive) => archive !== null)
  }

  // The running backend's files where this machine has no path to them, or null when they are
  // this machine's own; a preview asks this rather than guessing from the choice.
  async files(): Promise<BackendFiles | null> {
    await (this.begun ??= this.begin())
    return this.session?.files() ?? null
  }

  async access(): Promise<BackendAccess> {
    await (this.begun ??= this.begin())
    const remote = this.remote()
    return remote !== null ? { where: remote, filesHere: false } : { where: null, filesHere: true }
  }

  // Saves the choice and moves to it live: the new backend is brought up before the old one is
  // let go, so the page keeps working until the handshake names the new core. One that will not
  // start leaves the old running, with the problem for the settings page. The file is written only
  // after what it replaces has been started, so a first choice is not started twice over.
  async choose(location: BackendLocation): Promise<void> {
    await (this.begun ??= this.begin())
    await writeBackendLocation(this.locationFile, location)
    this.chosen = location
    if (location.kind === 'ssh') await this.rememberServer(location)
    this.switching = true
    try {
      await this.switchTo(location)
    } finally {
      this.switching = false
    }
  }

  private async switchTo(location: BackendLocation): Promise<void> {
    if (location.kind !== 'ssh') {
      const endpoint = await this.options.startLocal()
      const old = this.session
      this.session = null
      this.problem = null
      this.local = endpoint
      old?.stop()
      this.last = endpoint
      return
    }
    const session = this.makeSession(location.host, location.allowSharedStorage === true)
    const problem = await session.start()
    let endpoint: CoreEndpoint | null = null
    if (problem === null) endpoint = await session.endpoint()
    if (problem === null && endpoint !== null) {
      const old = this.session
      this.session = session
      this.problem = null
      old?.stop()
      this.last = endpoint
      return
    }
    session.stop()
    this.problem = problem ?? { kind: 'start', detail: 'core did not answer' }
    this.options.log?.(`[antumi] the backend on ${location.host} did not start: ${JSON.stringify(this.problem)}`)
    if (this.session === null) {
      // Nothing to fall back on but this machine's, as at a start that failed.
      this.local ??= await this.options.startLocal()
    }
  }

  // A saved server keeps the consent it was last used with, so switching back needs no new prompt.
  private async rememberServer(location: Extract<BackendLocation, { kind: 'ssh' }>): Promise<void> {
    await this.loadServers()
    if (!this.servers.some((server) => server.host === location.host)) return
    this.servers = this.servers.map((server) => server.host === location.host
      ? {
          host: server.host,
          ...(server.name !== undefined ? { name: server.name } : {}),
          ...(location.allowSharedStorage === true ? { allowSharedStorage: true } : {})
        }
      : server)
    await this.keepServers(this.servers)
  }

  // Moves to a host, or tries again the one that did not start. There is always one on, so the way off
  // one is to switch on another.
  async setOn(key: HostKey, on: boolean): Promise<HostChange> {
    await (this.begun ??= this.begin())
    const running = key === this.runningKey()
    if (!on) return running ? 'last' : 'done'
    if (running) return 'done'
    const location = (await this.hosts()).find((host) => host.key === key)?.location
    if (location === undefined) return 'unavailable'
    await this.choose(location)
    return 'done'
  }

  async addServer({ host, name }: NewServer): Promise<HostChange> {
    await this.loadServers()
    const known = this.servers.find((server) => server.host === host)
    if (known === undefined && this.servers.length >= SAVED_SERVER_LIMIT) return 'full'
    const server: SavedSshServer = { ...known, host, ...(name !== undefined && name !== '' ? { name } : {}) }
    await this.keepServers([server, ...this.servers.filter((each) => each !== known)])
    return this.setOn(`ssh:${host}`, true)
  }

  // A name left out is kept, an empty one taken away. Shared storage once accepted is what a server
  // refused over it was waiting for.
  async editServer({ key, name, allowSharedStorage }: ServerEdit): Promise<HostChange> {
    const location = (await this.hosts()).find((host) => host.key === key)?.location
    if (location?.kind !== 'ssh') return 'unavailable'
    const known = this.servers.find((server) => server.host === location.host)
    const named = name ?? known?.name ?? ''
    const allowed = allowSharedStorage ?? known?.allowSharedStorage ?? false
    const server: SavedSshServer = { host: location.host, ...(named !== '' ? { name: named } : {}), ...(allowed ? { allowSharedStorage: true } : {}) }
    await this.keepServers(known === undefined ? [server, ...this.servers] : this.servers.map((each) => (each === known ? server : each)))
    if (allowSharedStorage === undefined || key !== hostKey(this.chosen)) return 'done'
    this.chosen = { kind: 'ssh', host: location.host, ...(allowed ? { allowSharedStorage: true } : {}) }
    await writeBackendLocation(this.locationFile, this.chosen)
    return allowed ? this.setOn(key, true) : 'done'
  }

  // The one in use stays; one chosen that did not start is chosen no more.
  async removeServer(key: HostKey): Promise<HostChange> {
    await (this.begun ??= this.begin())
    if (key === this.runningKey()) return 'last'
    if (hostLocation(key)?.kind !== 'ssh') return 'unavailable'
    if (key === hostKey(this.chosen)) {
      const running = hostLocation(this.runningKey()) ?? { kind: 'local' }
      await writeBackendLocation(this.locationFile, running)
      this.chosen = running
      this.problem = null
    }
    await this.keepServers(this.servers.filter(({ host }) => `ssh:${host}` !== key))
    return 'done'
  }

  private async keepServers(servers: SavedSshServer[]): Promise<void> {
    await writeSavedServers(this.serversFile, { servers, whole: this.serversWhole })
    this.serversWhole = true
    this.servers = servers
  }

  private async loadServers(): Promise<void> {
    if (this.serversLoaded) return
    const { servers, whole } = await readSavedServers(this.serversFile)
    this.servers = servers
    this.serversWhole = whole
    this.serversLoaded = true
  }

  // Lets go of the tunnel; the server's backend runs on, as this machine's does.
  stop(): void {
    this.session?.stop()
    this.session = null
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
