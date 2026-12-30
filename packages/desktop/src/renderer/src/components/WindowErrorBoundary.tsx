import { Component, useEffect, useRef, type ErrorInfo, type ReactNode } from 'react'
import {
  dragDesktopPet,
  layoutDesktopPetOverlay,
  layoutRequestPopup,
  onDesktopPetGeometry,
  onRequestPopupGeometry,
  setDesktopPetInteractive,
  setRequestPopupInteractive
} from '../desktop-bridge'
import { t } from '../i18n'

export type CrashWindowKind = 'desktop-pet' | 'request-popup' | 'default'

export interface CrashWindowController {
  restore: () => void
  enableInteraction: () => void
  dismiss: () => void
  stop: () => void
}

// 保证独立悬浮窗在折叠、贴边或拖拽中断状态下崩溃时，也能展开到足够容纳提示与按钮的尺寸。
const FALLBACK_PET_OVERLAY = { kind: 'speech', width: 284, height: 180, peekExpanded: true } as const
const END_STALE_DRAG = { phase: 'end', screenX: 0, screenY: 0 } as const
const FALLBACK_POPUP_HEIGHT = 180

export function currentCrashWindowKind(): CrashWindowKind {
  if (typeof document === 'undefined') return 'default'
  const kind = document.documentElement.dataset.window
  if (kind === 'desktop-pet' || kind === 'request-popup') return kind
  return 'default'
}

function enableOverlayInteraction(kind: CrashWindowKind): void {
  if (kind === 'desktop-pet') {
    setDesktopPetInteractive(true)
    return
  }
  if (kind === 'request-popup') setRequestPopupInteractive(true)
}

export function dismissCrashWindow(kind: CrashWindowKind): void {
  if (kind === 'desktop-pet') {
    window.close()
    return
  }
  if (kind === 'request-popup') layoutRequestPopup(false, 0)
}

export function createCrashWindowController(kind: CrashWindowKind): CrashWindowController {
  if (kind === 'default') {
    return { restore: () => {}, enableInteraction: () => {}, dismiss: () => {}, stop: () => {} }
  }
  let active = true
  const enableInteraction = () => {
    if (!active) return
    enableOverlayInteraction(kind)
  }
  const restore = () => {
    if (!active) return
    if (kind === 'desktop-pet') {
      dragDesktopPet(END_STALE_DRAG)
      layoutDesktopPetOverlay(FALLBACK_PET_OVERLAY)
    } else {
      layoutRequestPopup(true, FALLBACK_POPUP_HEIGHT)
    }
    enableOverlayInteraction(kind)
  }
  restore()
  const unsubGeometry = kind === 'desktop-pet'
    ? onDesktopPetGeometry(enableInteraction)
    : onRequestPopupGeometry(enableInteraction)
  const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  if (hasWindow) window.addEventListener('load', restore)
  const stop = () => {
    if (!active) return
    active = false
    unsubGeometry()
    if (hasWindow) window.removeEventListener('load', restore)
  }
  const dismiss = () => {
    stop()
    dismissCrashWindow(kind)
  }
  return { restore, enableInteraction, dismiss, stop }
}

function CrashFallback({ kind }: { kind: CrashWindowKind }) {
  const controllerRef = useRef<CrashWindowController | null>(null)
  useEffect(() => {
    const controller = createCrashWindowController(kind)
    controllerRef.current = controller
    return () => {
      controller.stop()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [kind])
  const dismissible = kind === 'desktop-pet' || kind === 'request-popup'
  const handleDismiss = () => {
    if (controllerRef.current) controllerRef.current.dismiss()
    else dismissCrashWindow(kind)
  }
  return (
    <div className="app window-error-boundary" onPointerEnter={() => controllerRef.current?.enableInteraction()}>
      <section className="detail-empty" role="alert">
        <div className="detail-empty-body window-error-boundary-body">
          <h2>Antumi</h2>
          <p>{t('ContactAuthor.crashed')}</p>
          <div className="window-error-boundary-actions">
            <button type="button" className="button" onClick={() => location.reload()}>{t('ContactAuthor.reload')}</button>
            {dismissible && (
              <button type="button" className="button ghost" onClick={handleDismiss}>{t('ContactAuthor.close')}</button>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}

export class WindowErrorBoundary extends Component<{ children: ReactNode; windowKind?: CrashWindowKind }, { error: string | null }> {
  override state: { error: string | null } = { error: null }

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[WindowErrorBoundary]', error, info.componentStack)
  }

  override render() {
    if (this.state.error === null) return this.props.children
    return <CrashFallback kind={this.props.windowKind ?? currentCrashWindowKind()} />
  }
}
