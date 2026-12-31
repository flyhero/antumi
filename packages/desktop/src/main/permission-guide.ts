import { opendir, readFile, rm } from 'node:fs/promises'
import { z } from 'zod'
import { isProtectedFolder, MacPermission, protectedFolders, type Access, type PermissionCommand, type PermissionView, type ProtectedFolder } from '../shared/mac-permissions'
import { writeSettingsFile } from './settings-file'

const ReturnToSettings = z.object({ version: z.string(), selected: MacPermission })

export interface PermissionSystem {
  canReset: boolean
  disk(): Promise<Access>
  media(key: 'microphone' | 'screen'): Access
  check(folder: ProtectedFolder): Promise<Access>
  request(key: 'microphone' | 'screen'): Promise<void>
  settings(key: MacPermission): Promise<void>
  reset(key: MacPermission): Promise<boolean>
}

// Opening a directory can succeed even when reading it is denied. Never keep or send names.
export async function checkDirectory(path: string): Promise<Access> {
  try {
    const directory = await opendir(path, { bufferSize: 1 })
    try {
      await directory.read()
      return 'granted'
    } finally {
      await directory.close()
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'EPERM' || error.code === 'EACCES')) return 'blocked'
    return 'unavailable'
  }
}

export class PermissionGuide {
  private readonly access: PermissionView['access'] = {
    documents: 'unknown', desktop: 'unknown', downloads: 'unknown',
    disk: 'unknown', microphone: 'unknown', screen: 'unknown'
  }
  private selected?: MacPermission
  private tail = Promise.resolve()

  constructor(private file: string, private version: string, private system: PermissionSystem) {}

  // Focus events can arrive while a native permission sheet is still resolving.
  run(command: PermissionCommand): Promise<PermissionView | null> {
    const result = this.tail.then(() => this.apply(command))
    this.tail = result.then(() => {}, () => {})
    return result
  }

  // Only a trip to System Settings can survive a restart. Consume it once, in this version.
  private async resume(): Promise<MacPermission | undefined> {
    const raw = await readFile(this.file, 'utf8').catch(() => null)
    if (raw === null) return
    await rm(this.file, { force: true })
    try {
      const pending = ReturnToSettings.parse(JSON.parse(raw))
      if (pending.version === this.version) return pending.selected
    } catch {
      // A partial or obsolete marker must never open the dialog.
    }
  }

  private media(): void {
    this.access.microphone = this.system.media('microphone')
    this.access.screen = this.system.media('screen')
  }

  private async apply(command: PermissionCommand): Promise<PermissionView | null> {
    if (command === 'resume') {
      this.selected = await this.resume()
      if (!this.selected) return null
    } else if (command === 'finish' || command === 'manage' || command === 'refresh') {
      await rm(this.file, { force: true })
      if (command === 'finish') return null
      if (command === 'manage') this.selected = undefined
    }

    this.media()
    let error: PermissionView['error']
    if (typeof command === 'object') {
      this.selected = command.key
      error = await this.perform(command.key, command.action)
      this.media()
    } else {
      const disk = await this.system.disk()
      // A grant via full disk access says nothing about individual folders once it is off.
      if (command !== 'refresh' || disk !== this.access.disk) {
        for (const folder of protectedFolders) this.access[folder] = 'unknown'
      }
      this.access.disk = disk
    }
    return { selected: this.selected, access: { ...this.access }, canReset: this.system.canReset, error }
  }

  private async perform(key: MacPermission, action: 'request' | 'settings' | 'reset'): Promise<PermissionView['error']> {
    if (action === 'reset') {
      if (key === 'disk' || !this.system.canReset || this.access[key] !== 'blocked') return
      try {
        if (isProtectedFolder(key)) {
          this.access[key] = await this.system.check(key)
          if (this.access[key] !== 'blocked') return
        }
        if (!await this.system.reset(key)) return
      } catch {
        return 'reset'
      }
    }
    const deniedMic = key === 'microphone' && action === 'request' && this.access.microphone === 'blocked'
    if (action !== 'settings' && key !== 'disk' && !deniedMic) {
      try {
        if (isProtectedFolder(key)) {
          this.access[key] = await this.system.check(key)
          return
        }
        if (this.access[key] === 'restricted') return
        if (action === 'reset' || this.access[key] !== 'granted') await this.system.request(key)
        if (key === 'microphone' || this.system.media(key) === 'granted') return
      } catch {
        return 'request'
      }
    }
    // macOS may quit the process as soon as the user changes the switch.
    await writeSettingsFile(this.file, { version: this.version, selected: key }, false)
    try {
      await this.system.settings(key)
    } catch {
      await rm(this.file, { force: true })
      return 'open'
    }
  }
}
