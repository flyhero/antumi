import type { Rectangle } from 'electron'
import type { BrowserViewport } from '@antumi/protocol'
import { mobileClientHints, mobileUserAgent } from './user-agent'

export type DeviceClass = 'phone' | 'tablet' | 'desktop'

export interface ViewportWebContents {
  debugger: {
    isAttached(): boolean
    attach(protocolVersion?: string): void
    sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>
  }
  getURL(): string
  reload(): void
}

// What a size stands for, by its width as sites' own breakpoints split them; an agent's own size
// lands in the same classes as the presets.
export function deviceOf(viewport: BrowserViewport | null): DeviceClass {
  if (!viewport) return 'desktop'
  return viewport.width < 600 ? 'phone' : viewport.width < 1024 ? 'tablet' : 'desktop'
}

function normalizeScale(scale: number): number {
  return scale > 0 && scale < 1 ? scale : 1
}

function setDeviceMetrics(webContents: ViewportWebContents, viewport: BrowserViewport, scale: number): Promise<unknown> {
  const debug = webContents.debugger
  if (!debug.isAttached()) debug.attach('1.3')
  return debug.sendCommand('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 0,
    mobile: deviceOf(viewport) !== 'desktop',
    scale: normalizeScale(scale)
  })
}

// Holds the page at a size of its own, or lets it fill its view again. The debugger is the
// tab's (attached by its proxy); deviceScaleFactor 0 keeps the screen's own density. A phone or a
// tablet is that device, as DevTools' device mode makes it: Android Chrome's user agent and client
// hints, the page's <meta viewport> honoured, touch. A site that chose its layout from the user
// agent chose it when it was loaded, so a change of device loads the page again.
export async function applyViewport(webContents: ViewportWebContents, viewport: BrowserViewport | null, previous: BrowserViewport | null = null, scale = 1): Promise<void> {
  const debug = webContents.debugger
  if (!debug.isAttached()) debug.attach('1.3')
  const device = deviceOf(viewport)
  const mobile = device !== 'desktop'
  if (viewport) {
    await setDeviceMetrics(webContents, viewport, scale)
  } else {
    await debug.sendCommand('Emulation.clearDeviceMetricsOverride')
  }
  await debug.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: mobile, ...(mobile ? { maxTouchPoints: 5 } : {}) })
  // An empty user agent lifts the override: the tab's own again, which follows the site it is on.
  await debug.sendCommand('Emulation.setUserAgentOverride', mobile
    ? { userAgent: mobileUserAgent(process.versions.chrome, device === 'phone'), platform: 'Linux armv8l', userAgentMetadata: mobileClientHints(process.versions.chrome, device === 'phone') }
    : { userAgent: '' })
  if (device !== deviceOf(previous) && /^https?:\/\//i.test(webContents.getURL())) webContents.reload()
}

// Updates only the display scale of an already held viewport (e.g. while the panel resizes),
// without touching touch/user-agent overrides or reloading the page.
export async function applyViewportScale(webContents: ViewportWebContents, viewport: BrowserViewport, scale: number): Promise<void> {
  await setDeviceMetrics(webContents, viewport, scale)
}

// How much a held page shrinks to fit the panel; 1 when it already fits, or when the panel has no area yet.
export function viewportScale(bounds: Rectangle, viewport: BrowserViewport | null): number {
  if (!viewport || bounds.width <= 0 || bounds.height <= 0) return 1
  return Math.min(1, bounds.width / viewport.width, bounds.height / viewport.height)
}

// Where a view held at a size goes within the panel: as large as fits at that aspect, centred,
// so a phone-sized page stands in the middle of a wide panel rather than stretching across it.
export function fitViewport(bounds: Rectangle, viewport: BrowserViewport | null): Rectangle {
  if (!viewport || bounds.width <= 0 || bounds.height <= 0) return bounds
  const scale = viewportScale(bounds, viewport)
  const width = Math.round(viewport.width * scale)
  const height = Math.round(viewport.height * scale)
  return { x: bounds.x + Math.round((bounds.width - width) / 2), y: bounds.y + Math.round((bounds.height - height) / 2), width, height }
}
