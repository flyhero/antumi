import type { CoreEndpoint } from '@antumi/protocol'
import { isProcessAlive, readCoreEndpoint, type BackendStop, type DaemonBuildState } from '@antumi/protocol/node'
import { ensureBackend, readDaemonBuild, replaceOldDaemon, replaceStaleDaemon, restoreCore } from './backend'
import type { HostSession } from './backend-sessions'

// This machine's backend: found by core.json, with paths and files as they are here.
export class LocalSession implements HostSession {
  readonly where = null

  constructor(private readonly onCoreReady?: (endpoint: CoreEndpoint) => void) {}

  // Tells of core itself, once it is up. One that does not come up is only logged here:
  // endpoint() has none then.
  async start(): Promise<null> {
    await ensureBackend(this.onCoreReady)
    return null
  }

  restoreCore(): Promise<void> {
    return restoreCore(this.onCoreReady)
  }

  async endpoint(): Promise<CoreEndpoint | null> {
    const endpoint = await readCoreEndpoint()
    // Drop a stale core.json whose process has already exited so renderers wait for the new
    // core instead of stalling ~2s on Windows TCP ECONNREFUSED and entering backoff.
    if (endpoint && endpoint.pid > 0 && !isProcessAlive(endpoint.pid)) return null
    return endpoint
  }

  replaceOldDaemon(): Promise<void> {
    return replaceOldDaemon()
  }

  daemonBuild(): Promise<DaemonBuildState> {
    return readDaemonBuild()
  }

  replaceStaleDaemon(confirmed?: readonly string[]): Promise<BackendStop> {
    return replaceStaleDaemon(confirmed)
  }

  // Core here reads the browser host's file.
  setBrowserHost(): void {}

  // Daemon and core run on without the app.
  stop(): void {}

  toBackendPath(path: string): string {
    return path
  }

  fromBackendPath(path: string): string {
    return path
  }

  // The system's own choice.
  dialogStart(): undefined {
    return undefined
  }

  files(): null {
    return null
  }

  // The browser goes out from here already.
  async socksPort(): Promise<null> {
    return null
  }
}
