import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { RpcConnection } from '@antumi/protocol'
import { useCore, useHostKey } from '../core-store'
import { useInterruptedHosts } from '../host-links'
import { coreOf } from '../hosts'
import { t } from '../i18n'
import { acquirePooledTerminal, pooledRpc, type AcquiredTerminal } from './terminal-pool'
import { attachTerminalSession } from './terminal-session'
import { terminalSelectionPlace, trackTerminalSelection, type TerminalSelectionPoint } from './terminal-selection'

const ignore = () => {}

// selectionAction: shown by a passage just selected with the mouse, until it is cleared, the view
// scrolls or the user types; dismiss puts it away. hidden keeps the terminal, and what it shows, for
// when it is shown again.
export function SessionTerminal({ sessionId, hidden = false, selectionAction }: { sessionId: string; hidden?: boolean; selectionAction?: (dismiss: () => void) => ReactNode }) {
  const hostKey = useHostKey()
  const slot = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLDivElement>(null)
  const acquiredRef = useRef<AcquiredTerminal | null>(null)
  const live = useCore((s) => s.rpc)
  const away = useInterruptedHosts()(hostKey)
  // Beside other hosts, one out of reach keeps its last screen, over the connection that drew it.
  const held = useRef<RpcConnection | null>(null)
  if (live || !away) held.current = live
  const rpc = held.current ?? (away ? pooledRpc(sessionId) : null)
  const [picked, setPicked] = useState<TerminalSelectionPoint | null>(null)
  const dismiss = useCallback(() => setPicked(null), [])

  // Mounts synchronously before paint so warm pooled terminals appear on the very first frame
  // without a blank flash, and cold attaches start their RPC immediately.
  useLayoutEffect(() => {
    const slotElement = slot.current
    const bounds = frame.current
    if (!slotElement || !bounds || !rpc) {
      return
    }
    const acquired = acquirePooledTerminal(hostKey, rpc, sessionId, slotElement)
    acquiredRef.current = acquired
    const { host, term, sessionState, sendSize } = acquired
    // Opened by the user, so keystrokes should reach the shell at once.
    if (!hidden) term.focus()

    const lost = () => coreOf(hostKey).getState().rpc !== rpc
    const stopSession = lost() ? ignore : attachTerminalSession({ rpc, term, sessionId, state: sessionState, sendSize, lost })
    const input = term.onData((data) => {
      setPicked(null)
      if (lost()) return
      void rpc.call('sessions.write', { sessionId, data }).catch(ignore)
    })
    const stopPicking = trackTerminalSelection({ element: host, frame: bounds, getSelection: () => term.getSelection(), onPicked: setPicked })
    const selection = term.onSelectionChange(() => { if (!term.hasSelection()) setPicked(null) })
    const scroll = term.onScroll(() => setPicked(null))
    return () => {
      stopSession()
      input.dispose()
      stopPicking()
      selection.dispose()
      scroll.dispose()
      acquired.release()
      acquiredRef.current = null
    }
  }, [rpc, sessionId, hostKey])

  // Nothing typed reaches it, and nothing typed is to come out later.
  useLayoutEffect(() => {
    const term = acquiredRef.current?.term
    if (term) term.options.disableStdin = away
  }, [away, rpc, sessionId, hostKey])

  useEffect(() => {
    if (hidden) {
      setPicked(null)
      return
    }
    acquiredRef.current?.term.focus()
  }, [hidden])

  // FitAddon sizes rows from the host's box and ignores its padding, so the
  // padding and background live on a frame around a padding-free host.
  return (
    <div className="terminal-frame" ref={frame} hidden={hidden} data-interrupted={away || undefined}>
      <div className="terminal-slot" ref={slot} />
      {away && <span className="host-mark-state terminal-away" role="status">{t('HostMark.interrupted')}</span>}
      {picked && selectionAction && <SelectionAction at={picked} frame={frame.current}>{selectionAction(dismiss)}</SelectionAction>}
    </div>
  )
}

function SelectionAction({ at, frame, children }: { at: TerminalSelectionPoint; frame: HTMLDivElement | null; children: ReactNode }) {
  const action = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState(at)
  useLayoutEffect(() => {
    const element = action.current
    if (!element || !frame) return
    const position = () => setPlace(terminalSelectionPlace({
      at,
      frame: { width: frame.clientWidth, height: frame.clientHeight },
      action: { width: element.offsetWidth, height: element.offsetHeight }
    }))
    position()
    const observer = new ResizeObserver(position)
    observer.observe(element)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [at, frame])
  return <div ref={action} className="terminal-selection-action" style={{ left: place.x, top: place.y }}>{children}</div>
}
