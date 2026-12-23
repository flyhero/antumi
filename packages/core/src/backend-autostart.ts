import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { access, constants, lstat, mkdir, readFile, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { BackendAutostart } from '@antumi/protocol'
import { Rejection } from './rejection'

// Starts a server's backend again after the server restarts (docs/REMOTE.md, 开机自启): a systemd
// unit of the user's own that runs the helper a desktop leaves in ~/.antumi/bin, whose path stays
// while the backend's folders come and go with each version.
//
// Files alone switch it, as `systemctl --user enable` would: core may have no user manager to ask,
// and the unit matters only when the next one starts.

const UNIT = 'antumi-backend.service'

export type AutostartHost = {
  platform: NodeJS.Platform
  // The user's home, and the data home where the server's environment names another.
  home: string
  antumiHome?: string
  // Whether systemd runs this system.
  systemd: () => boolean
  machineId: () => Promise<string>
  loginctl: (args: string[]) => Promise<string>
  user: string
}

const execute = promisify(execFile)

// An account the directory service cannot name just now is known by its number, which loginctl takes too.
function userName(): string {
  try {
    return os.userInfo().username
  } catch {
    return String(process.getuid?.() ?? '')
  }
}

const thisHost = (): AutostartHost => ({
  platform: process.platform,
  home: os.homedir(),
  ...(process.env.ANTUMI_HOME ? { antumiHome: path.resolve(process.env.ANTUMI_HOME) } : {}),
  systemd: () => existsSync('/run/systemd/system'),
  machineId: async () => (await readFile('/etc/machine-id', 'utf8')).trim(),
  loginctl: async (args) => (await execute('loginctl', args, { timeout: 15_000 })).stdout,
  user: userName()
})

// In a quoted value of a unit file: % starts a specifier, and \ and " are the quoting's own.
const quoted = (value: string) => `"${value.replace(/[\\"]/g, '\\$&').replaceAll('%', '%%')}"`

export function autostartUnit(machineId: string, antumiHome?: string): string {
  return [
    '# Written by Antumi: Settings, Runtime location, Start with the server. Turning it off removes this file.',
    '[Unit]',
    'Description=Antumi backend',
    // A home shared by several machines must not start a second backend on another of them.
    `ConditionHost=${machineId}`,
    // Quiet once Antumi is gone from the server.
    'ConditionPathExists=%h/.antumi/bin/antumi-phone',
    '',
    '[Service]',
    'Type=oneshot',
    'ExecStart=%h/.antumi/bin/antumi-phone start',
    ...(antumiHome ? [`Environment=${quoted(`ANTUMI_HOME=${antumiHome}`)}`] : []),
    // What systemd tells its own services, which the agents started from here are not.
    'UnsetEnvironment=INVOCATION_ID JOURNAL_STREAM SYSTEMD_EXEC_PID MANAGERPID MEMORY_PRESSURE_WATCH MEMORY_PRESSURE_WRITE',
    // The backend stays when the helper that started it ends, and when one agent runs out of memory.
    'KillMode=process',
    'OOMPolicy=continue',
    'TimeoutStartSec=300',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')
}

export class BackendAutostartService {
  constructor(private readonly host: AutostartHost = thisHost()) {}

  private readonly units = () => path.join(this.host.home, '.config', 'systemd', 'user')
  private readonly unit = () => path.join(this.units(), UNIT)
  private readonly wanted = () => path.join(this.units(), 'default.target.wants', UNIT)

  async status(): Promise<BackendAutostart> {
    const { user } = this.host
    if (!(await this.supported())) return { supported: false, enabled: false, lingering: false, user }
    const [unit, wanted, lingering] = await Promise.all([exists(this.unit()), exists(this.wanted()), this.lingering()])
    return { supported: true, enabled: unit && wanted, lingering, user }
  }

  async set(enabled: boolean): Promise<BackendAutostart> {
    if (!(await this.supported())) throw new Rejection('backend-autostart-unsupported')
    if (enabled) await this.enable()
    else await this.disable()
    return this.status()
  }

  // The helper is there only where a desktop reached this machine over SSH.
  private async supported(): Promise<boolean> {
    if (this.host.platform !== 'linux' || !this.host.systemd()) return false
    return access(path.join(this.host.home, '.antumi', 'bin', 'antumi-phone'), constants.X_OK).then(() => true, () => false)
  }

  private async lingering(): Promise<boolean> {
    // Fails for a user with neither a session nor lingering.
    return (await this.host.loginctl(['show-user', this.host.user, '--property=Linger']).catch(() => '')).trim() === 'Linger=yes'
  }

  private async enable(): Promise<void> {
    if (!(await this.lingering())) {
      const failed = await this.host.loginctl(['--no-ask-password', 'enable-linger', this.host.user]).then(() => null, String)
      if (!(await this.lingering())) throw new Rejection('backend-autostart-linger', 'this user may not run services without being logged in', failed ?? undefined)
    }
    await mkdir(path.dirname(this.wanted()), { recursive: true })
    const partial = `${this.unit()}.${process.pid}.partial`
    await writeFile(partial, autostartUnit(await this.host.machineId(), this.host.antumiHome))
    await rename(partial, this.unit())
    await rm(this.wanted(), { force: true })
    await symlink(this.unit(), this.wanted())
  }

  // Lingering stays: the backend may be running under it, with agents at work, and so may services
  // of the user's own. The interface says how to withdraw it.
  private async disable(): Promise<void> {
    await rm(this.wanted(), { force: true })
    await rm(this.unit(), { force: true })
    // Only where nothing else is in it.
    await rmdir(path.dirname(this.wanted())).catch(() => {})
  }
}

// The link itself, which may point nowhere.
const exists = (file: string) => lstat(file).then(() => true, () => false)
