import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app, desktopCapturer, dialog, shell, systemPreferences } from 'electron'
import type { MacPermission } from '../shared/mac-permissions'
import { BUNDLE_ID, bundleOf } from './app-bundle-swap'
import type { NativeArgs, NativeKey } from './native-text'
import { checkDirectory, PermissionGuide, type PermissionSystem } from './permission-guide'

const run = promisify(execFile)
const settings = {
  documents: 'FilesAndFolders', desktop: 'FilesAndFolders', downloads: 'FilesAndFolders',
  disk: 'AllFiles', microphone: 'Microphone', screen: 'ScreenCapture'
} as const
const services = {
  documents: 'SystemPolicyDocumentsFolder', desktop: 'SystemPolicyDesktopFolder', downloads: 'SystemPolicyDownloadsFolder',
  microphone: 'Microphone', screen: 'ScreenCapture'
} as const

type Text = <K extends NativeKey>(key: K, ...args: NativeArgs<K>) => string

export function macPermissionGuide(text: Text): PermissionGuide {
  const bundle = app.isPackaged && bundleOf(app.getPath('exe'))
  const system: PermissionSystem = {
    canReset: Boolean(bundle),
    media(key) {
      const status = systemPreferences.getMediaAccessStatus(key)
      if (status === 'denied') return 'blocked'
      return status === 'not-determined' ? 'prompt' : status
    },
    check: (folder) => checkDirectory(app.getPath(folder)),
    async disk() {
      // macOS checks SystemPolicyAllFiles on opening this protected directory.
      // Never list it or open its contents. Missing or unexpected paths prove nothing.
      try {
        const dir = await open('/Library/Application Support/com.apple.TCC',
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        await dir.close()
        return 'granted'
      } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'EPERM' ? 'blocked' : 'unknown'
      }
    },
    async request(key) {
      if (key === 'microphone') {
        if (systemPreferences.getMediaAccessStatus(key) === 'not-determined') {
          await systemPreferences.askForMediaAccess(key)
        }
        return
      }
      // Electron has no askForMediaAccess('screen'). Request display sources without thumbnails.
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false }).catch(() => [])
    },
    async settings(key) {
      // The full disk access picker starts in Applications, even when this copy lives elsewhere.
      if (key === 'disk' && bundle) shell.showItemInFolder(bundle)
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_' + settings[key])
    },
    async reset(key: MacPermission) {
      if (!bundle || key === 'disk') return false
      const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(bundle, 'Contents', 'Info.plist')])
      if (stdout.trim() !== BUNDLE_ID) throw new Error('Unexpected app identifier')
      const names = {
        documents: text('Native.permissionDocuments'), desktop: text('Native.permissionDesktop'),
        downloads: text('Native.permissionDownloads'), microphone: text('Native.permissionMicLabel'),
        screen: text('Native.permissionScreen')
      }
      const { response } = await dialog.showMessageBox({
        type: 'question',
        message: text('Native.permissionConfirm', { name: names[key] }),
        buttons: [text('Native.cancel'), text('Native.permissionReset')],
        defaultId: 0, cancelId: 0
      })
      if (response !== 1) return false
      await run('/usr/bin/tccutil', ['reset', services[key], BUNDLE_ID], { timeout: 5000 })
      return true
    }
  }
  return new PermissionGuide(join(app.getPath('userData'), 'mac-permission-return.json'), app.getVersion(), system)
}
