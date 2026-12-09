import { useCallback, useEffect, useRef } from 'react'

const DELTA_LINE = 1
const DELTA_PAGE = 2
const LINE_PIXELS = 32
const ACTIVE_TAB_SELECTOR = '[data-active], [role="tab"][aria-selected="true"]'

type WheelSource = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>

export type HorizontalWheelElement = WheelSource & {
  scrollLeft: number
  readonly scrollWidth: number
  readonly clientWidth: number
}

export type WheelDeltaEvent = {
  deltaX: number
  deltaY: number
  deltaMode: number
  ctrlKey: boolean
  metaKey: boolean
  defaultPrevented: boolean
  preventDefault(): void
}

function wheelPixels(delta: number, mode: number, pageSize: number): number {
  if (mode === DELTA_LINE) return delta * LINE_PIXELS
  if (mode === DELTA_PAGE) return delta * pageSize
  return delta
}

// Translates vertical wheel notches into horizontal scroll for single-row tab strips,
// leaving horizontal trackpad swipes, Shift+wheel, and pinch-zoom to the browser.
export function scrollTabStripByWheel(
  element: Pick<HorizontalWheelElement, 'scrollLeft' | 'scrollWidth' | 'clientWidth'>,
  event: WheelDeltaEvent
): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey) return false
  const maxScroll = element.scrollWidth - element.clientWidth
  if (maxScroll <= 0) return false
  if (event.deltaY === 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return false
  const delta = wheelPixels(event.deltaY, event.deltaMode, element.clientWidth)
  if (delta === 0) return false
  const before = element.scrollLeft
  element.scrollLeft = Math.min(maxScroll, Math.max(0, before + delta))
  if (element.scrollLeft === before) return false
  event.preventDefault()
  return true
}

function isWheelDeltaEvent(event: Event): event is Event & WheelDeltaEvent {
  return 'deltaY' in event && typeof event.deltaY === 'number'
    && 'deltaX' in event && typeof event.deltaX === 'number'
    && 'deltaMode' in event && typeof event.deltaMode === 'number'
    && 'ctrlKey' in event && typeof event.ctrlKey === 'boolean'
    && 'metaKey' in event && typeof event.metaKey === 'boolean'
}

// Attached directly instead of React's onWheel, which is passive and cannot call preventDefault.
export function attachTabStripWheelScroll(element: HorizontalWheelElement): () => void {
  const onWheel = (event: Event) => {
    if (!isWheelDeltaEvent(event)) return
    scrollTabStripByWheel(element, event)
  }
  element.addEventListener('wheel', onWheel, { passive: false })
  return () => element.removeEventListener('wheel', onWheel)
}

export function scrollActiveTabIntoView(
  strip: { querySelector(selector: string): { scrollIntoView?(options?: ScrollIntoViewOptions): void } | null } | null
): boolean {
  const active = strip?.querySelector(ACTIVE_TAB_SELECTOR)
  if (!active?.scrollIntoView) return false
  active.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  return true
}

// Attaches wheel scrolling whenever the strip mounts (including after empty-state returns)
// and keeps the active tab in view when tabs are opened or switched.
export function useTabStripScroll<T extends HTMLElement = HTMLDivElement>(activeKey: string | null | undefined, count: number) {
  const strip = useRef<T | null>(null)
  const detach = useRef<(() => void) | null>(null)
  const ref = useCallback((node: T | null) => {
    detach.current?.()
    detach.current = null
    strip.current = node
    if (node) detach.current = attachTabStripWheelScroll(node)
  }, [])
  useEffect(() => {
    if (!activeKey) return
    scrollActiveTabIntoView(strip.current)
  }, [activeKey, count])
  return ref
}
