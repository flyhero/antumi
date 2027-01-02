import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { Area } from './popup-placement'

const Placement = z.object({
  bounds: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }),
  maximized: z.boolean(),
  fullScreen: z.boolean()
})
export type Placement = z.infer<typeof Placement>

// How much of the top edge must be on a display for the window to be dragged by hand, and how far
// above the display it may sit.
const GRIP = { width: 100, height: 30, above: 8 }
const SETTLE_MS = 500

// Where to open a window last left at `saved`. A display may have gone or changed since: with the
// top edge out of reach only the size is kept, and the window is centred. A window may lie across
// displays, so it is fitted to all of them together.
export function restoredBounds(saved: Area, workAreas: readonly Area[], primary: Area): Area | { width: number; height: number } {
  const reachable = workAreas.some((area) =>
    Math.min(saved.x + saved.width, area.x + area.width) - Math.max(saved.x, area.x) >= GRIP.width &&
    saved.y >= area.y - GRIP.above && saved.y <= area.y + area.height - GRIP.height)
  const area = reachable ? around(workAreas) : primary
  const width = Math.min(saved.width, area.width)
  const height = Math.min(saved.height, area.height)
  if (!reachable) return { width, height }
  return { x: width < saved.width ? area.x : saved.x, y: height < saved.height ? area.y : saved.y, width, height }
}

function around(areas: readonly Area[]): Area {
  const x = Math.min(...areas.map((area) => area.x))
  const y = Math.min(...areas.map((area) => area.y))
  return {
    x,
    y,
    width: Math.max(...areas.map((area) => area.x + area.width)) - x,
    height: Math.max(...areas.map((area) => area.y + area.height)) - y
  }
}

// Read and written synchronously: a few bytes, needed before the window exists and while it closes.
export function readPlacement(file: string): Placement | null {
  try {
    const parsed = Placement.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function writePlacement(file: string, placement: Placement): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(`${file}.tmp`, JSON.stringify(placement))
    renameSync(`${file}.tmp`, file)
  } catch (error: unknown) {
    console.error('[antumi] the window placement was not saved', error)
  }
}

export interface PlacedWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  isMaximized(): boolean
  isFullScreen(): boolean
  getNormalBounds(): Area
  on(event: 'resize' | 'move' | 'maximize' | 'unmaximize' | 'enter-full-screen' | 'leave-full-screen' | 'close', listener: () => void): unknown
}

// Saved once the window settles, not only as it closes: a crash or a system shutdown closes nothing.
export function keepPlacement(window: PlacedWindow, file: string): void {
  let pending: NodeJS.Timeout | undefined
  const save = (): void => {
    clearTimeout(pending)
    // Minimized, Windows no longer says whether it was maximized: what was saved before stands.
    if (window.isDestroyed() || window.isMinimized()) return
    writePlacement(file, { bounds: window.getNormalBounds(), maximized: window.isMaximized(), fullScreen: window.isFullScreen() })
  }
  const later = (): void => {
    clearTimeout(pending)
    pending = setTimeout(save, SETTLE_MS)
  }
  window.on('resize', later)
  window.on('move', later)
  window.on('maximize', later)
  window.on('unmaximize', later)
  window.on('enter-full-screen', later)
  window.on('leave-full-screen', later)
  window.on('close', save)
}
