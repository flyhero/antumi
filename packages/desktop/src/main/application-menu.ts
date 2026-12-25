import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'
import { AGENT_PREVIEW_SCHEME } from '../shared/agent-preview'
import { PREVIEW_SCHEME } from '../shared/file-preview'
import { nativeText, type NativeLabel } from './native-text'

// Copy the decoded image in place. The renderer can display preview files but cannot fetch them.
export function imageContextMenu(
  language: string,
  { mediaType, hasImageContents, srcURL, x, y }: Pick<ContextMenuParams, 'mediaType' | 'hasImageContents' | 'srcURL' | 'x' | 'y'>,
  copy: (x: number, y: number) => void
) {
  if (mediaType !== 'image' || !hasImageContents) return []
  if (!['blob', PREVIEW_SCHEME, AGENT_PREVIEW_SCHEME].some((scheme) => srcURL.startsWith(`${scheme}:`))) return []
  return [{ label: nativeText(language, 'Native.copyImage'), click: () => copy(x, y) }]
}

// Keep the stock desktop actions while making their authored labels follow the interface.
export function applicationMenu(language: string, platform: string): MenuItemConstructorOptions[] {
  const label = (key: NativeLabel) => nativeText(language, key)
  const role = (role: NonNullable<MenuItemConstructorOptions['role']>, key: NativeLabel): MenuItemConstructorOptions => ({ role, label: label(key) })
  const separator: MenuItemConstructorOptions = { type: 'separator' }
  return [
    ...(platform === 'darwin' ? [{ label: 'Antumi', submenu: [
      role('about', 'Native.about'), separator,
      role('services', 'Native.services'), separator,
      role('hide', 'Native.hide'), role('hideOthers', 'Native.hideOthers'), role('unhide', 'Native.showAll'), separator,
      role('quit', 'Native.quitAntumi')
    ] }] : []),
    { label: label('Native.file'), submenu: [role('close', 'Native.closeWindow'), ...(platform === 'darwin' ? [] : [role('quit', 'Native.quit')])] },
    { label: label('Native.edit'), submenu: [
      role('undo', 'Native.undo'), role('redo', 'Native.redo'), separator,
      role('cut', 'Native.cut'), role('copy', 'Native.copy'), role('paste', 'Native.paste'),
      role('pasteAndMatchStyle', 'Native.pasteAndMatchStyle'), role('delete', 'Native.delete'), separator,
      role('selectAll', 'Native.selectAll')
    ] },
    { label: label('Native.view'), submenu: [
      role('reload', 'Native.reload'), role('forceReload', 'Native.forceReload'), role('toggleDevTools', 'Native.toggleDevTools'), separator,
      role('resetZoom', 'Native.actualSize'), role('zoomIn', 'Native.zoomIn'), role('zoomOut', 'Native.zoomOut'), separator,
      role('togglefullscreen', 'Native.toggleFullScreen')
    ] },
    { role: 'windowMenu', label: label('Native.window'), submenu: [
      role('minimize', 'Native.minimize'), role('zoom', 'Native.zoom'),
      ...(platform === 'darwin' ? [separator, role('front', 'Native.bringAllToFront')] : [])
    ] }
  ]
}
