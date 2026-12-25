import { compareVersions, PROTOCOL_VERSION, type CoreEndpoint } from '@antumi/protocol'
import type { BackendStop } from '@antumi/protocol/node'
import type { HostDaemonBuild } from '../shared/daemon-build'
import { hostKey, hostLocation, type BackendLocation, type ConnectedHost, type HostChange, type HostKey, type HostPlaces, type HostStartup, type NewServer, type SavedSshServer, type ServerEdit } from '../shared/backend-location'
import { readBackendLocation } from './backend-location'
import { readSavedServers, SAVED_SERVER_LIMIT, writeSavedServers } from './backend-servers'
import { BackendSessions, type BackendSessionsParts } from './backend-sessions'
import type { BrowserHost } from './browser/browser-host'
import { readHostSwitches, writeHostSwitches } from './host-switches'
import { LocalSession } from './local-session'
import { SessionOpener, type SessionOpenerOptions } from './session-opener'
import { listDistros, type WslDistro } from './wsl/wsl-distros'

// The hosts this app can be connected to, and which of them the user has switched on: this machine, a
// WSL distro (docs/WSL.md), a server over SSH (docs/REMOTE.md). Those that are on are all connected at
// once, through BackendSessions, and none stands in for another. There is no host of the app's own:
// whoever needs one names it.

export type AppBackendOptions = SessionOpenerOptions & {
  // Which hosts are on, beside the app's other preferences.
  hostsFile: string
  // The servers the user added.
  serversFile: string
  // The one place an app from before several could be on ran its backend. Read while hostsFile is not
  // there, and for whose the browser's shared session was; never written. Both, and the file, can go
  // once nobody upgrades from 0.23 any more.
  locationFile: string
  onSshStartup?: (startup: HostStartup) => void
  onCoreReady?: (host: HostKey, endpoint: CoreEndpoint) => void
  // The hosts, when that is no longer what was last told.
  onHostsChanged?: (hosts: ConnectedHost[]) => void
}

export type AppBackendParts = Partial<Pick<BackendSessionsParts, 'local' | 'open' | 'hostId'>> & {
  distros?: typeof listDistros
  wslSupported?: () => Promise<boolean>
  endConnection?: (destination: string) => Promise<void>
}

// How long quitting waits for a step under way on a server.
const LAST_STEP_MS = 500

type BrowserAccess = Pick<BrowserHost, 'connect' | 'disconnect'>

export class AppBackend {
  readonly sessions: BackendSessions
  private on: readonly HostKey[] = []
  private servers: readonly SavedSshServer[] = []
  // Whether the files say more than was understood of them, which writing over them would lose.
  private serversWhole = true
  private switchesUnreadable = false
  private distros: readonly WslDistro[] = []
  private former: HostKey = 'local'
  private read: Promise<void> | null = null
  private begun: Promise<Promise<unknown>[]> | null = null
  private changing: Promise<unknown> = Promise.resolve()
  private browser: BrowserAccess | null = null
  private readonly lending = new Map<HostKey, Promise<void>>()
  // Why the browser could not be lent to a host, for its row to say.
  private readonly browserProblems = new Map<HostKey, string>()
  // The servers connected to in this run, one switched off since too.
  private readonly reached = new Set<string>()
  private told = ''
  private stopped = false
  private readonly opener: SessionOpener

  // Tests stand their own sessions in.
  constructor(private readonly options: AppBackendOptions, private readonly parts: AppBackendParts = {}) {
    const opener = new SessionOpener(options)
    this.opener = opener
    this.sessions = new BackendSessions({
      local: parts.local ?? new LocalSession((endpoint) => options.onCoreReady?.('local', endpoint)),
      open: (location, reports) => {
        if (location.kind === 'ssh') this.reached.add(location.host)
        return parts.open ? parts.open(location, reports) : opener.open(location, reports)
      },
      onCoreReady: (host, endpoint) => options.onCoreReady?.(host, endpoint),
      onSshStartup: (host, progress) => options.onSshStartup?.({ host, progress }),
      onReconnect: (host) => { if (this.browserProblems.has(host)) this.lend(host) },
      ...(parts.hostId ? { hostId: parts.hostId } : {}),
      onChange: (host) => this.hostChanged(host)
    })
  }

  private hostChanged(host: HostKey): void {
    // One found to be another's computer only after its core restarted may have the browser already.
    if (this.sessions.sameAs(host)) this.queueLending(host, async (browser) => browser.disconnect(host))
    this.tell()
    this.connectFreed()
  }

  // One that was the same computer as another takes its place once that one is let go of.
  private connectFreed(): void {
    if (this.stopped) return
    for (const host of this.on) {
      if (!this.sessions.freed(host)) continue
      this.sessions.stop(host)
      void this.launch(host)
    }
  }

  // Connects to every host that is on, all at once. Done when each is up or has failed, which none of
  // the others hears of.
  async start(): Promise<void> {
    await Promise.all(await this.begin())
  }

  private begin(): Promise<Promise<unknown>[]> {
    this.begun ??= this.readHosts().then(() => this.stopped ? [] : this.on.map((host) => this.launch(host)))
    return this.begun
  }

  private async launch(host: HostKey): Promise<void> {
    // A change still on its way as the app quits.
    if (this.stopped) return
    await this.sessions.start(this.locationOf(host))
    this.lend(host)
  }

  private readHosts(): Promise<void> {
    this.read ??= (async () => {
      await this.readServers()
      const former = await readBackendLocation(this.options.locationFile)
      this.former = hostKey(former)
      const on = await readHostSwitches(this.options.hostsFile)
      if (on === 'absent') await this.carryOver(former)
      // This machine asks nothing of any other.
      else this.on = on === 'unreadable' ? ['local'] : on
      this.switchesUnreadable = on === 'unreadable'
    })()
    return this.read
  }

  private async readServers(): Promise<void> {
    const { servers, whole } = await readSavedServers(this.options.serversFile)
    this.servers = servers
    this.serversWhole = whole
  }

  // The first start with switches: on is what the app was on until now, and nothing else, so that no
  // backend is started that was not before. Without a choice on file that is this machine.
  private async carryOver(former: BackendLocation): Promise<void> {
    this.on = [this.former]
    if (former.kind === 'ssh') {
      const known = this.servers.find((server) => server.host === former.host)
      const server = { host: former.host, ...known, ...(former.allowSharedStorage === true ? { allowSharedStorage: true } : {}) }
      this.servers = known ? this.servers.map((each) => each === known ? server : each) : [server, ...this.servers]
    }
    try {
      if (former.kind === 'ssh') await this.keepServers([...this.servers])
      await writeHostSwitches(this.options.hostsFile, this.on, false)
    } catch (error) {
      // The next start works it out again.
      console.error('[antumi] the hosts were not recorded', error)
    }
  }

  // The host a window named, if the app is connected to it; null refuses the rest, so nothing asked of
  // one machine is ever done on another, this machine included.
  connected(named: unknown): HostKey | null {
    return this.on.find((host) => host === named && this.sessions.connected(host)) ?? null
  }

  // The same, once that host is no longer on its way. It waits for no other.
  async settled(named: unknown): Promise<HostKey | null> {
    await this.begin()
    const host = this.on.find((each) => each === named)
    return host && await this.sessions.settled(host) ? this.connected(host) : null
  }

  isOn(host: HostKey): boolean {
    return this.on.includes(host)
  }

  // Waits for no backend, nor for wsl.exe: one that is starting is listed as that, and the distros
  // once places() has asked for them.
  async hosts(): Promise<ConnectedHost[]> {
    await this.readHosts()
    return this.listed()
  }

  private listed(): ConnectedHost[] {
    const known: HostKey[] = ['local', ...this.distros.map(({ name }): HostKey => `wsl:${name}`), ...this.servers.map(({ host }): HostKey => `ssh:${host}`)]
    // One switched on stays listed though its server's entry, or wsl.exe's word of it, is gone.
    return [...known, ...this.on.filter((host) => !known.includes(host))].map((key) => this.describe(key))
  }

  private describe(key: HostKey): ConnectedHost {
    const location = this.locationOf(key)
    const on = this.isOn(key)
    const core = on ? this.sessions.core(key) : null
    const sameAs = on ? this.sessions.sameAs(key) : null
    const interruption = on ? this.sessions.interruption(key) : null
    const browserProblem = on ? this.browserProblems.get(key) : undefined
    const distro = location.kind === 'wsl' ? this.distros.find(({ name }) => name === location.distro) : undefined
    return {
      key,
      location,
      name: this.serverOf(location)?.name || null,
      on,
      state: on ? this.sessions.state(key) : 'off',
      problem: on ? this.sessions.problem(key) : null,
      access: on ? this.sessions.access(key) : null,
      version: core?.version ?? null,
      // This machine's is kept to this build.
      newer: key !== 'local' && core?.version !== undefined && compareVersions(core.version, this.options.version) > 0,
      mismatch: !core || core.protocolVersion === PROTOCOL_VERSION ? null : core.protocolVersion > PROTOCOL_VERSION ? 'app' : 'backend',
      distro: distro ? { version: distro.version, isDefault: distro.isDefault } : null,
      ...(interruption ? { interruption } : {}),
      ...(sameAs ? { sameAs } : {}),
      ...(browserProblem === undefined ? {} : { browserProblem })
    }
  }

  private serverOf(location: BackendLocation): SavedSshServer | undefined {
    return location.kind === 'ssh' ? this.servers.find((server) => server.host === location.host) : undefined
  }

  // A host's place, with the consent its server was given.
  private locationOf(host: HostKey): BackendLocation {
    const location = hostLocation(host) ?? { kind: 'local' }
    return { ...location, ...(this.serverOf(location)?.allowSharedStorage === true ? { allowSharedStorage: true } : {}) }
  }

  private tell(): void {
    if (this.stopped) return
    const hosts = this.listed()
    const text = JSON.stringify(hosts)
    if (text === this.told) return
    this.told = text
    this.options.onHostsChanged?.(hosts)
  }

  // Where else this app can connect, asking wsl.exe anew. A list it will not give leaves the one known.
  async places(): Promise<HostPlaces> {
    await this.readHosts()
    const ssh = await this.opener.sshSupported()
    if (!await (this.parts.wslSupported ?? (() => this.opener.wslSupported()))()) return { ssh, wsl: 'no' }
    const answer = await (this.parts.distros ?? listDistros)()
    if (answer.status !== 'ok') return { ssh, wsl: 'unlisted' }
    this.distros = answer.distros
    this.tell()
    return { ssh, wsl: 'listed' }
  }

  // One change at a time, each on the hosts the last one left.
  private change(work: () => Promise<HostChange>): Promise<HostChange> {
    const done = this.changing.then(async () => {
      await this.begin()
      // It may only have been out of reach at the start.
      if (!this.serversWhole) await this.readServers()
      const result = await work()
      this.tell()
      return result
    }).catch((error: unknown) => {
      console.error('[antumi] the hosts were not changed', error)
      return 'failed' as const
    })
    this.changing = done
    return done
  }

  // Connects to a host, installing and starting its backend where that is needed, or lets go of one,
  // whose daemon, core and agents run on. Switching on one that failed tries it again. Answers once the
  // choice is kept; how the host fares is told as it goes.
  setOn(host: HostKey, on: boolean): Promise<HostChange> {
    return this.change(async () => {
      if (on) return this.switchOn(host)
      return this.isOn(host) ? this.switchOff(host) : 'done'
    })
  }

  private async switchOn(host: HostKey): Promise<HostChange> {
    if (!this.isOn(host)) {
      if (!this.canConnect(host)) return 'unavailable'
      await this.keepOn([...this.on, host])
    } else if (this.sessions.state(host) === 'failed') this.letGo(host)
    else return 'done'
    void this.launch(host)
    return 'done'
  }

  // A distro of WSL 1 has no way to run a backend.
  private canConnect(host: HostKey): boolean {
    return this.listed().some(({ key, location, distro }) => key === host && (location.kind !== 'wsl' || distro?.version === 2))
  }

  private async switchOff(host: HostKey, closeTabs = false): Promise<HostChange> {
    // With none on there would be no app to use.
    if (this.on.length === 1) return 'last'
    await this.keepOn(this.on.filter((each) => each !== host))
    this.letGo(host, closeTabs)
    return 'done'
  }

  private async keepOn(on: HostKey[]): Promise<void> {
    await writeHostSwitches(this.options.hostsFile, on, this.switchesUnreadable)
    this.switchesUnreadable = false
    this.on = on
  }

  // Its tabs stay for when it is back, unless it is not to come back.
  private letGo(host: HostKey, closeTabs = false): void {
    this.sessions.stop(host)
    this.browserProblems.delete(host)
    this.queueLending(host, async (browser) => browser.disconnect(host, { closeTabs }))
    this.connectFreed()
  }

  // Adds a server and switches it on.
  addServer({ host, name }: NewServer): Promise<HostChange> {
    return this.change(async () => {
      const known = this.servers.find((server) => server.host === host)
      if (!known && this.servers.length >= SAVED_SERVER_LIMIT) return 'full'
      const server = { ...known, host, ...(name ? { name } : {}) }
      await this.keepServers([server, ...this.servers.filter((each) => each !== known)])
      return this.switchOn(`ssh:${host}`)
    })
  }

  // A name shows at once. Shared storage once accepted is what a server refused over it was waiting
  // for; for one that is connected it counts from the next time.
  editServer({ key, name, allowSharedStorage }: ServerEdit): Promise<HostChange> {
    return this.change(async () => {
      const location = this.listed().find((host) => host.key === key)?.location
      if (location?.kind !== 'ssh') return 'unavailable'
      const known = this.serverOf(location)
      const named = name === undefined ? known?.name : name
      const allowed = allowSharedStorage ?? known?.allowSharedStorage
      const server = { host: location.host, ...(named ? { name: named } : {}), ...(allowed ? { allowSharedStorage: true } : {}) }
      await this.keepServers(known ? this.servers.map((each) => each === known ? server : each) : [server, ...this.servers])
      return allowSharedStorage && this.isOn(key) ? this.switchOn(key) : 'done'
    })
  }

  // Forgets a server, letting go of it first, and closes the tabs it has here, which nothing would lead
  // to any more; those it left when it was switched off too. Nothing there is touched, nor the browser
  // session its tabs had, which it finds again if it is added again.
  removeServer(key: HostKey): Promise<HostChange> {
    return this.change(async () => {
      if (hostLocation(key)?.kind !== 'ssh') return 'unavailable'
      if (this.isOn(key)) {
        const result = await this.switchOff(key, true)
        if (result !== 'done') return result
      } else this.letGo(key, true)
      await this.keepServers(this.servers.filter(({ host }) => `ssh:${host}` !== key))
      return 'done'
    })
  }

  private async keepServers(servers: SavedSshServer[]): Promise<void> {
    await writeSavedServers(this.options.serversFile, { servers, whole: this.serversWhole })
    this.serversWhole = true
    this.servers = servers
  }

  // Whose the browser's shared session is, when that is not on record yet: the one the app was on
  // before several could be.
  async browserOwner(): Promise<HostKey> {
    await this.readHosts()
    return this.former
  }

  // Lets the cores use the built-in browser: of every host that is connected, and of the others as they
  // are. A core of this machine left running while it is switched off does not find it.
  useBrowser(browser: BrowserAccess): void {
    this.browser = browser
    for (const host of this.on) this.lend(host)
  }

  private lend(host: HostKey): void {
    this.queueLending(host, async (browser) => {
      if (!this.connected(host)) return
      try {
        await this.sessions.joinBrowser(host, browser)
        this.browserProblems.delete(host)
      } catch (error) {
        if (this.connected(host)) this.browserProblems.set(host, error instanceof Error ? error.message : String(error))
        throw error
      } finally {
        this.tell()
      }
    })
  }

  // One step at a time for a host, so letting go of it and connecting again end as they were asked.
  private queueLending(host: HostKey, step: (browser: BrowserAccess) => Promise<void>): void {
    const { browser } = this
    if (!browser || this.stopped) return
    const next = (this.lending.get(host) ?? Promise.resolve())
      .then(() => step(browser))
      .catch((error: unknown) => console.error(`[antumi] the browser was not lent to ${host}`, error))
    this.lending.set(host, next)
  }

  private connectedHosts(): HostKey[] {
    return this.on.filter((host) => this.sessions.connected(host))
  }

  // One host's failure keeps no other from being looked after, nor what the others say now from being
  // read: it is only logged.
  async replaceOldDaemon(): Promise<void> {
    await Promise.all(this.connectedHosts().map((host) => this.sessions.replaceOldDaemon(host).catch((error: unknown) => {
      console.error(`[antumi] the old daemon at ${host} was not replaced`, error)
    })))
  }

  // The daemon's build at each host where this build can say; none for one that is off, or whose old
  // daemon may be being replaced as it starts.
  async daemonBuilds(): Promise<HostDaemonBuild[]> {
    await this.begin()
    const builds = await Promise.all(this.connectedHosts().filter((host) => this.sessions.state(host) !== 'starting').map(async (host) => ({ host, state: await this.sessions.daemonBuild(host) })))
    return builds.flatMap(({ host, state }) => state && this.isOn(host) ? [{ host, state }] : [])
  }

  async replaceStaleDaemon(named: HostKey, confirmed?: readonly string[]): Promise<BackendStop | null> {
    const host = this.connected(named)
    return host && this.sessions.replaceStaleDaemon(host, confirmed)
  }

  // Lets go of every host; daemon and core run on wherever they are. One still connecting goes on to
  // install and start nothing.
  stop(): void {
    this.stopped = true
    this.sessions.stopAll()
  }
  // Once stopped, as the app quits: ends the ssh connections of this run, which would else stay up for
  // minutes with nobody using them. One with a step still going on its server is left to finish it. Null
  // where there is nothing to wait for.
  endConnections(): Promise<void> | null {
    if (this.reached.size === 0) return null
    const end = this.parts.endConnection ?? ((destination) => this.opener.endConnection(destination))
    return Promise.all([...this.reached].map(async (destination) => {
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), LAST_STEP_MS) })
      const over = await Promise.race([this.sessions.ended(`ssh:${destination}`).then(() => true), late])
      clearTimeout(timer)
      if (over) await end(destination)
    })).then(() => {}, (error: unknown) => console.error('[antumi] an ssh connection was not ended', error))
  }
}
