import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { keepPlacement, readPlacement, restoredBounds, type PlacedWindow } from './main-window-placement'

const laptop = { x: 0, y: 25, width: 1512, height: 944 }
const external = { x: 1512, y: 0, width: 2560, height: 1415 }

describe('restoredBounds', () => {
  it('puts a window back where it was, on any display', () => {
    const saved = { x: 1900, y: 200, width: 1600, height: 1000 }
    expect(restoredBounds(saved, [laptop, external], laptop)).toEqual(saved)
  })

  it('leaves a window lying across two displays as it was', () => {
    const saved = { x: 1400, y: 100, width: 1900, height: 1200 }
    expect(restoredBounds(saved, [laptop, external], laptop)).toEqual(saved)
  })

  it('keeps only the size when its display is gone, fitted to the primary one', () => {
    expect(restoredBounds({ x: 1900, y: 200, width: 1600, height: 900 }, [laptop], laptop)).toEqual({ width: 1512, height: 900 })
  })

  it('centres a window whose top edge is above the display', () => {
    expect(restoredBounds({ x: 100, y: -400, width: 1000, height: 700 }, [laptop], laptop)).toEqual({ width: 1000, height: 700 })
  })

  it('shrinks a window larger than its display and starts it at that edge', () => {
    expect(restoredBounds({ x: 40, y: 60, width: 2400, height: 800 }, [laptop], laptop)).toEqual({ x: 0, y: 60, width: 1512, height: 800 })
  })
})

describe('keepPlacement', () => {
  const folders: string[] = []
  afterEach(() => {
    vi.useRealTimers()
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
  })

  function fake() {
    const folder = mkdtempSync(join(tmpdir(), 'antumi-placement-'))
    folders.push(folder)
    const file = join(folder, 'window-placement.json')
    const listeners = new Map<string, () => void>()
    const state = { bounds: { x: 10, y: 30, width: 1000, height: 700 }, maximized: false, fullScreen: false, minimized: false }
    const window: PlacedWindow = {
      isDestroyed: () => false,
      isMinimized: () => state.minimized,
      isMaximized: () => state.maximized,
      isFullScreen: () => state.fullScreen,
      getNormalBounds: () => state.bounds,
      on: (event, listener) => listeners.set(event, listener)
    }
    keepPlacement(window, file)
    return { file, state, emit: (event: string) => listeners.get(event)?.() }
  }

  it('saves once moving stops, and at once on close', () => {
    vi.useFakeTimers()
    const { file, state, emit } = fake()
    emit('move')
    expect(readPlacement(file)).toBeNull()
    vi.advanceTimersByTime(500)
    expect(readPlacement(file)?.bounds).toEqual(state.bounds)
    state.maximized = true
    emit('close')
    expect(readPlacement(file)?.maximized).toBe(true)
  })

  it('leaves what was saved while minimized', () => {
    const { file, state, emit } = fake()
    state.maximized = true
    emit('close')
    state.maximized = false
    state.minimized = true
    emit('close')
    expect(readPlacement(file)?.maximized).toBe(true)
  })

  it('reads a damaged file as nothing saved', () => {
    const { file } = fake()
    writeFileSync(file, '{"bounds":')
    expect(readPlacement(file)).toBeNull()
  })
})
