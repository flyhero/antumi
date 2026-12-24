import type { SpawnOptions } from 'node:child_process'
import { antumiPaths, sshControlDir } from '@antumi/protocol/node'
import type { BackendLocation } from '../shared/backend-location'
import type { StartupReports } from './backend-sessions'
import type { BackendElsewhere } from './linux-backend/backend-elsewhere'
import { bundledRemoteBackend, REMOTE_PLATFORMS, type RemotePlatform } from './linux-backend/bundled-archive'
import type { LinuxBackendArchive } from './linux-backend/linux-backend'
import { fetchNodeInto } from './linux-backend/managed-node'
import { endSharedConnection, nodeSshHost, sshExecutable, type SshHost } from './ssh/ssh-command'
import { SshSession } from './ssh/ssh-session'
import { WslSession } from './wsl/wsl-session'

// Makes the session for a host elsewhere, out of what this build carries: the one place that looks
// at which kind a location is.

export type SessionOpenerOptions = {
  version: string
  packaged: boolean
  platform: NodeJS.Platform
  resources: string
  // Where the remote archives are in a build that does not carry them: one made from source, pointed
  // at pack-linux-backend's and pack-mac-backend's output to try a remote backend.
  linuxBackendFolder?: string
  // An ssh config in place of ~/.ssh/config, from source only: to reach a throwaway server.
  sshConfig?: string
  // Where Node archives fetched for a machine that cannot download them itself are kept.
  nodeCache: string
}

export class SessionOpener {
  constructor(private readonly options: SessionOpenerOptions) {}

  // The archive a machine of this system and architecture takes, where the installer put it; null
  // in a build without it.
  private remoteArchive(platform: RemotePlatform): Promise<LinuxBackendArchive | null> {
    if (this.options.packaged) return bundledRemoteBackend(this.options.resources, platform)
    const folder = this.options.linuxBackendFolder
    return folder ? bundledRemoteBackend(folder, platform, '') : Promise.resolve(null)
  }

  // The archive a WSL distro takes; null off Windows or in a build without it.
  private wslArchive(): Promise<LinuxBackendArchive | null> {
    return this.options.platform === 'win32' ? this.remoteArchive('linux-x64') : Promise.resolve(null)
  }

  async wslSupported(): Promise<boolean> {
    return (await this.wslArchive()) !== null
  }

  async sshSupported(): Promise<boolean> {
    if (!sshExecutable(nodeSshHost(null))) return false
    for (const platform of REMOTE_PLATFORMS) {
      if (await this.remoteArchive(platform)) return true
    }
    return false
  }

  private sshHost(): SshHost {
    const real = nodeSshHost(sshControlDir(antumiPaths().home))
    const config = this.options.packaged ? undefined : this.options.sshConfig
    return config ? { ...real, spawn: (file: string, args: string[], spawnOptions: SpawnOptions) => real.spawn(file, ['-F', config, ...args], spawnOptions) } : real
  }

  // Ends the connection to a server that its sessions share.
  endConnection(destination: string): Promise<void> {
    return endSharedConnection(this.sshHost(), destination)
  }

  // Not started. Null where this build cannot run a backend there; this machine's is no session
  // elsewhere.
  async open(location: BackendLocation, reports: StartupReports): Promise<BackendElsewhere | null> {
    if (location.kind === 'local') return null
    if (location.kind === 'wsl') {
      const archive = await this.wslArchive()
      return archive && new WslSession({ distro: location.distro, version: this.options.version, archive, fetchNode: fetchNodeInto(this.options.nodeCache), reportLink: reports.link, reportLost: reports.lost })
    }
    return new SshSession({
      destination: location.host,
      version: this.options.version,
      archive: (platform) => this.remoteArchive(platform),
      host: this.sshHost(),
      fetchNode: fetchNodeInto(this.options.nodeCache),
      allowSharedStorage: location.allowSharedStorage === true,
      report: (stage) => reports.stage(location.host, stage),
      reportProblem: reports.problem,
      reportTunnelError: reports.tunnelError,
      reportLink: reports.link,
      reportLost: reports.lost
    })
  }
}
