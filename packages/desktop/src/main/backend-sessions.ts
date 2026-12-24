import { connectRpc, coreUrl, PROTOCOL_VERSION, type CoreEndpoint } from '@antumi/protocol'
import type { BackendStop, DaemonBuildState } from '@antumi/protocol/node'
import { hostKey, needsTheUser, type BackendAccess, type BackendLocation, type BackendProblem, type HostKey, type HostStartup, type HostState, type RemoteBackend, type SshBackendProblem, type SshStartupProgress, type SshStartupStage } from '../shared/backend-location'
import { backendAccess, type BackendElsewhere, type BackendFiles } from './linux-backend/backend-elsewhere'
import type { BrowserEntry, BrowserMachine } from './browser/browser-machine'
import { SshStartup } from './ssh/ssh-startup'

// The backends this app is connected to, one per host: this machine's, a WSL distro's, a server's.
// Each has its own session, start and problem, and none waits for another. Which hosts there should
// be is the caller's to say.

// A host's backend as it is reached from here: one elsewhere, or this machine's own.
export type HostSession = Omit<BackendElsewhere, 'where'> & {
  // Null for this machine.
  readonly where: RemoteBackend | null
  // Brings back a core that went away, for a session whose endpoint() does not do that itself.
  restoreCore?(): Promise<void>
  // Whether its daemon is one this build should replace, and doing it, for a backend whose daemon is
  // this app's own binary.
  daemonBuild?(): Promise<DaemonBuildState>
  replaceStaleDaemon?(confirmed?: readonly string[]): Promise<BackendStop>
  // Once stopped: when what it was doing there is over, for a session that installs and starts one.
  ended?(): Promise<void>
}

// What a session on a server says while it starts.
export type StartupReports = {
  stage(host: string, stage: SshStartupStage): void
  problem(problem: SshBackendProblem): void
  tunnelError(detail: string | null): void
  // The tunnel to it came up, or went and is being started again.
  link(up: boolean): void
  // It was up, and an attempt to reach it again failed.
  lost(problem: BackendProblem): void
}

export type BackendSessionsParts = {
  // This machine's backend, there from the first: its paths and files need no connection.
  local: HostSession
  // The session for a host elsewhere, not started; null where this app cannot run a backend there.
  open(location: BackendLocation, reports: StartupReports): Promise<HostSession | null>
  // Core on a host elsewhere answered for the first time. This machine's session tells of its own.
  onCoreReady?(host: HostKey, endpoint: CoreEndpoint): void
  onSshStartup?(host: HostKey, progress: SshStartupProgress): void
  // The way to a host elsewhere is there again after it went.
  onReconnect?(host: HostKey): void
  // What state(), problem() or core() answers for a host may have changed.
  onChange?(host: HostKey): void
  // Asks a core which machine it is on; tests answer for it.
  hostId?(endpoint: CoreEndpoint): Promise<string | null>
}

// Null from a core too old to say, or that this app cannot talk to.
async function askHostId(endpoint: CoreEndpoint): Promise<string | null> {
  if (endpoint.protocolVersion !== PROTOCOL_VERSION) return null
  const rpc = await connectRpc(coreUrl(endpoint))
  rpc.close()
  return rpc.hostId ?? null
}

type HostEntry = {
  session: HostSession | null
  // Whether it has started once; a session that did brings its backend back by itself.
  up: boolean
  // The core it last answered with, and whether it has gone out of reach since.
  core: CoreEndpoint | null
  lost: boolean
  // What the last attempt to reach it again said, while it is lost.
  interruption: string | null
  stopped: boolean
  // The end of the session before it at this host, whose last step may still be running there.
  before: Promise<unknown> | null
  problem: BackendProblem | null
  // Which machine it is, as the core with this token said; null from one too old to say.
  hostId: string | null
  askedOf: string | null
  asking: Promise<void> | null
  // The host connected before it that is the same machine: this one is let go of, and is no host of
  // its own until that one is.
  sameAs: HostKey | null
  connecting: Promise<BackendProblem | null> | null
  started: Promise<BackendProblem | null> | null
  startup: SshStartup
  restoring: Promise<void> | null
  restoreChecked: number
}

const RESTORE_CHECK_MS = 5_000

export class BackendSessions {
  private readonly entries = new Map<HostKey, HostEntry>()

  constructor(private readonly parts: BackendSessionsParts) {
    // This machine's core is found by its file, whether or not this app started it.
    this.entries.set('local', this.newEntry('local'))
  }

  private newEntry(host: HostKey, before: HostEntry | null = null): HostEntry {
    const here = host === 'local'
    const entry: HostEntry = {
      session: here ? this.parts.local : null,
      up: here,
      core: null,
      lost: false,
      interruption: null,
      stopped: false,
      before: before && Promise.allSettled([before.before, before.connecting]).then(() => before.session?.ended?.()),
      problem: null,
      hostId: null,
      askedOf: null,
      asking: null,
      sameAs: null,
      connecting: here ? Promise.resolve(null) : null,
      started: null,
      // A session let go of may still have something to say, about a host since started anew.
      startup: new SshStartup((progress) => { if (!entry.stopped) this.parts.onSshStartup?.(host, progress) }),
      restoring: null,
      restoreChecked: 0
    }
    return entry
  }

  private entryFor(host: HostKey): HostEntry {
    const known = this.entries.get(host)
    if (known && !known.stopped) return known
    const entry = this.newEntry(host, known ?? null)
    this.entries.set(host, entry)
    return entry
  }

  private changed(host: HostKey, entry: HostEntry, to: Partial<Pick<HostEntry, 'up' | 'core' | 'lost' | 'interruption' | 'problem'>>): void {
    Object.assign(entry, to)
    if (!entry.lost) entry.interruption = null
    if (!entry.stopped) this.parts.onChange?.(host)
  }

  // Installs and starts the backend of a host elsewhere, once, and joins it: null once core answers.
  // This machine's needs no joining; start() is what launches it. One that failed is tried again
  // after stop().
  connect(location: BackendLocation): Promise<BackendProblem | null> {
    const host = hostKey(location)
    const entry = this.entryFor(host)
    entry.connecting ??= this.join(host, entry, location).catch((error: unknown) => {
      entry.session?.stop()
      return this.failed(host, entry, { kind: 'start', detail: String(error) })
    })
    return entry.connecting
  }

  private failed(host: HostKey, entry: HostEntry, problem: BackendProblem): BackendProblem {
    if (host !== 'local') entry.session = null
    if (!entry.stopped) console.error(`[antumi] the backend at ${host} did not start: ${JSON.stringify(problem)}`)
    this.changed(host, entry, { problem })
    return problem
  }

  private async join(host: HostKey, entry: HostEntry, location: BackendLocation): Promise<BackendProblem | null> {
    // Two installs at once would remove each other's files.
    if (entry.before) await entry.before
    if (entry.stopped) return null
    const session = await this.parts.open(location, {
      stage: (destination, stage) => entry.startup.stage(destination, stage),
      problem: (problem) => entry.startup.failed(problem),
      tunnelError: (detail) => entry.startup.tunnelError(detail),
      // Up says nothing of a core not heard from yet.
      link: (up) => {
        if (!entry.up || entry.stopped) return
        this.changed(host, entry, { lost: !up || !entry.core })
        if (up) this.parts.onReconnect?.(host)
      },
      lost: (problem) => this.stayedAway(host, entry, problem)
    })
    // Stopped while it opened: nothing is installed or started for a host no longer wanted.
    if (entry.stopped) return null
    if (!session) return this.failed(host, entry, { kind: 'install', detail: 'This build of the app carries no backend for it.' })
    entry.session = session
    const problem = await session.start()
    if (entry.stopped) return null
    if (problem) {
      session.stop()
      return this.failed(host, entry, problem)
    }
    // Whether it is a machine already connected is known before anybody hears that it is up.
    await this.reach(host, entry).catch(() => null)
    if (entry.stopped || entry.sameAs) return null
    this.changed(host, entry, { up: true })
    return null
  }

  // One that was up and could not be reached again. Over what waiting may cure it is tried again, by its
  // session; over the rest it has failed as at a first start, until the user tries it anew.
  private stayedAway(host: HostKey, entry: HostEntry, problem: BackendProblem): void {
    if (!entry.up || !entry.lost || entry.stopped) return
    if (!needsTheUser(problem)) {
      this.changed(host, entry, { interruption: ('detail' in problem && problem.detail.trim()) || null })
      return
    }
    entry.session?.stop()
    entry.up = false
    this.failed(host, entry, problem)
  }

  // Connects to a host and tells of its core, once; for this machine, launches daemon and core.
  start(location: BackendLocation): Promise<BackendProblem | null> {
    const host = hostKey(location)
    const entry = this.entryFor(host)
    entry.started ??= host === 'local' ? this.startHere(entry) : this.connect(location).then((problem) => {
      if (entry.up && !entry.lost && entry.core && !entry.stopped) this.parts.onCoreReady?.(host, entry.core)
      return problem
    })
    return entry.started
  }

  // A core that did not come up here may yet: whoever asks for its endpoint next learns, and clears
  // the problem.
  private async startHere(entry: HostEntry): Promise<BackendProblem | null> {
    try {
      const problem = await this.parts.local.start()
      if (problem) return this.failed('local', entry, problem)
      if (await this.reach('local', entry)) return null
      return entry.stopped || entry.sameAs ? null : this.failed('local', entry, { kind: 'start', detail: '' })
    } catch (error) {
      return this.failed('local', entry, { kind: 'start', detail: String(error) })
    }
  }

  // Asks a session where its core is, and keeps what that says of the host.
  private async reach(host: HostKey, entry: HostEntry): Promise<CoreEndpoint | null> {
    const { session } = entry
    const endpoint = (await session?.endpoint()) ?? null
    // It failed in the meantime.
    if (session !== entry.session) return null
    if (endpoint && entry.askedOf !== endpoint.token) await (entry.asking ??= this.identify(host, entry, endpoint).finally(() => { entry.asking = null }))
    if (entry.stopped) return null
    if (entry.sameAs) {
      this.changed(host, entry, { up: false, core: endpoint, problem: null })
      return null
    }
    if (endpoint) this.changed(host, entry, { core: endpoint, lost: false, problem: null })
    else if (entry.core || host !== 'local') this.changed(host, entry, { lost: true })
    return endpoint
  }

  // Asked of each core once. The first host to say an id has it for as long as it is switched on, out of
  // reach or not, so two ways to one machine never take turns. A core that could not be asked is no
  // duplicate, keeps what was known of it, and is asked again the next time it is reached.
  private async identify(host: HostKey, entry: HostEntry, endpoint: CoreEndpoint): Promise<void> {
    let id: string | null
    try {
      id = await (this.parts.hostId ?? askHostId)(endpoint)
    } catch (error) {
      console.error(`[antumi] the core at ${host} did not say which machine it is on`, error)
      return
    }
    if (entry.stopped) return
    entry.askedOf = endpoint.token
    entry.hostId = id
    const first = id === null ? undefined : [...this.entries].find(([, other]) => other !== entry && !other.stopped && !other.sameAs && other.hostId === id)
    entry.sameAs = first?.[0] ?? null
    if (!first) return
    console.error(`[antumi] ${host} is the same computer as ${first[0]}, which is connected already`)
    entry.session?.stop()
    if (host !== 'local') entry.session = null
  }

  // The host this one is another way to; null for a host of its own.
  sameAs(host: HostKey): HostKey | null {
    const entry = this.entries.get(host)
    return entry && !entry.stopped ? entry.sameAs : null
  }

  // Whether it was let go of for another that has since been switched off, or turned out to be another
  // machine: starting it again after stop() connects to it.
  freed(host: HostKey): boolean {
    const same = this.sameAs(host)
    if (!same) return false
    const first = this.entries.get(same)
    return !first || first.stopped || first.sameAs !== null || first.hostId !== this.entries.get(host)?.hostId
  }

  // Once a host is no longer on its way: whether it is connected.
  async settled(host: HostKey): Promise<boolean> {
    await this.entries.get(host)?.connecting?.catch(() => null)
    return this.connected(host)
  }

  connected(host: HostKey): boolean {
    const entry = this.entries.get(host)
    return entry !== undefined && entry.up && !entry.stopped
  }

  problem(host: HostKey): BackendProblem | null {
    return this.entries.get(host)?.problem ?? null
  }

  // For a host that is to be connected; one not started yet is about to be. `off` is one let go of as
  // the same machine as another.
  state(host: HostKey): HostState {
    const entry = this.entries.get(host)
    if (!entry || entry.stopped) return 'starting'
    if (entry.sameAs) return 'off'
    if (entry.problem) return 'failed'
    if (entry.lost) return 'interrupted'
    return entry.core ? 'up' : 'starting'
  }

  // Why it is still out of reach, as the last attempt said.
  interruption(host: HostKey): string | null {
    return this.state(host) === 'interrupted' ? this.entries.get(host)?.interruption ?? null : null
  }

  // The core last heard from there, which outlives its going out of reach.
  core(host: HostKey): Pick<CoreEndpoint, 'version' | 'protocolVersion'> | null {
    return this.entries.get(host)?.core ?? null
  }

  // Available while the host is still starting, for a window that opens midway.
  sshStartup(host: HostKey): SshStartupProgress | null {
    return this.entries.get(host)?.startup.progress() ?? null
  }

  // Every host's that has begun, one that failed too: the window says why.
  sshStartups(): HostStartup[] {
    return [...this.entries].flatMap(([host, entry]) => {
      const progress = entry.stopped ? null : entry.startup.progress()
      return progress ? [{ host, progress }] : []
    })
  }

  // Asked anew each time: core has another port and token after a restart. A host that is starting
  // answers once it has.
  async endpoint(host: HostKey): Promise<CoreEndpoint | null> {
    const entry = this.entries.get(host)
    await entry?.connecting?.catch(() => null)
    if (!entry?.up || entry.stopped) return null
    const endpoint = await this.reach(host, entry)
    if (endpoint) entry.startup.connecting()
    return endpoint
  }

  // Asked while a window looks for core, which it does only without one. Not before the host's own
  // start, and at most every few seconds however many windows retry.
  restoreCore(host: HostKey): void {
    const entry = this.entries.get(host)
    if (!entry?.started || !entry.session?.restoreCore || entry.restoring || Date.now() - entry.restoreChecked < RESTORE_CHECK_MS) return
    entry.restoring = entry.started
      .then(() => entry.session?.restoreCore?.())
      .catch((error: unknown) => console.error('[antumi] core was not started again', error))
      .finally(() => {
        entry.restoring = null
        entry.restoreChecked = Date.now()
      })
  }

  async replaceOldDaemon(host: HostKey): Promise<void> {
    await this.entries.get(host)?.session?.replaceOldDaemon()
  }

  // Null where the daemon is not this app's own binary.
  async daemonBuild(host: HostKey): Promise<DaemonBuildState | null> {
    return (await this.entries.get(host)?.session?.daemonBuild?.()) ?? null
  }

  async replaceStaleDaemon(host: HostKey, confirmed?: readonly string[]): Promise<BackendStop | null> {
    return (await this.entries.get(host)?.session?.replaceStaleDaemon?.(confirmed)) ?? null
  }

  // Where core on that host finds the built-in browser; for a host that is connected.
  setBrowserHost(host: HostKey, browser: BrowserEntry | null): void {
    this.entries.get(host)?.session?.setBrowserHost(browser)
  }

  // Lets that host's core use the built-in browser, its tabs going out through its machine and
  // their downloads put there, and tells it where to find it. This machine's core reads the host
  // file, which the browser writes; for a host that is connected. Rejects, the browser not joined, where
  // the way out through the host's machine did not open: its agents have no browser then, rather than
  // one that reaches this machine's ports for the host's.
  async joinBrowser(host: HostKey, browser: { connect(machine: BrowserMachine): Promise<BrowserEntry> }): Promise<void> {
    const port = await this.socksPort(host)
    const entry = await browser.connect({
      host,
      hostId: () => this.hostId(host),
      proxy: port === null ? null : `socks5://127.0.0.1:${port}`,
      // The files asked for at each download: the host may have been let go of and started again.
      mirror: this.files(host) ? async (local) => {
        const put = await this.files(host)?.put(local, 'downloads')
        return put?.kind === 'ok' ? put.path : null
      } : null
    })
    this.setBrowserHost(host, entry)
  }

  private async hostId(host: HostKey): Promise<string | null> {
    try {
      return await this.endpoint(host) ? this.entries.get(host)?.hostId ?? null : null
    } catch {
      return null
    }
  }

  // Null for a host with no session, as are the answers below.
  access(host: HostKey): BackendAccess | null {
    const session = this.entries.get(host)?.session
    return session ? backendAccess(session) : null
  }

  // A path chosen on this machine as that host's core names it; null for one it cannot reach.
  toBackendPath(host: HostKey, path: string): string | null {
    return this.entries.get(host)?.session?.toBackendPath(path) ?? null
  }

  // A path that host's core named as this machine opens it; null for one with no spelling here.
  fromBackendPath(host: HostKey, path: string): string | null {
    return this.entries.get(host)?.session?.fromBackendPath(path) ?? null
  }

  dialogStart(host: HostKey): string | undefined {
    return this.entries.get(host)?.session?.dialogStart()
  }

  files(host: HostKey): BackendFiles | null {
    return this.entries.get(host)?.session?.files() ?? null
  }

  async socksPort(host: HostKey): Promise<number | null> {
    const session = this.entries.get(host)?.session
    if (!session) throw new Error(`there is no session at ${host}`)
    return session.socksPort()
  }

  // Lets go of a host: of the tunnel, for one elsewhere. Its daemon and core run on, and starting it
  // again opens a new session.
  stop(host: HostKey): void {
    const entry = this.entries.get(host)
    if (!entry || entry.stopped) return
    entry.stopped = true
    entry.session?.stop()
  }

  // Once a host let go of has nothing of its session's still running there.
  async ended(host: HostKey): Promise<void> {
    const entry = this.entries.get(host)
    await Promise.allSettled([entry?.before, entry?.connecting])
    await entry?.session?.ended?.()
  }

  // One still connecting too, which would otherwise go on to install and start a backend.
  stopAll(): void {
    for (const host of this.entries.keys()) this.stop(host)
  }
}
