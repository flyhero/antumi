import type { PanelKind } from '../../../shared/panel-window'
import { useWindow } from '../window-store'
import { usePanelWindowShortcuts } from '../panel-shortcuts'
import { BrowserSidePanel } from './BrowserSidePanel'
import { EachHost, FrontScope } from './HostScopes'
import { FilesPanel } from './FilesPanel'
import { GitPanel } from './GitPanel'
import { SearchPalette } from './SearchPalette'
import { TerminalPanel } from './TerminalPanel'
import { ErrorToast } from './ErrorToast'
import { ProjectTrustDialog } from './ProjectTrustDialog'
import { useOccludesBrowser } from '../browser-occlusion'

// One panel, filling a window that can move to another display or become its own desktop.
export function PanelWindow({ kind }: { kind: PanelKind }) {
  const search = useWindow((state) => state.search)
  const error = useWindow((state) => state.error)
  useOccludesBrowser(Boolean(error))
  usePanelWindowShortcuts(kind)
  return (
    <div className="app panel-window">
      {/* As in the dock: of the host in front, told by what main's window has selected. */}
      <FrontScope>{kind === 'browser' ? <BrowserSidePanel windowed /> : kind === 'files' ? <FilesPanel windowed /> : kind === 'git' ? <GitPanel windowed /> : <TerminalPanel windowed />}</FrontScope>
      {kind === 'files' && search && <SearchPalette initial={search} />}
      <EachHost><ProjectTrustDialog /></EachHost>
      {error && <ErrorToast message={error} />}
    </div>
  )
}
