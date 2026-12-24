import { afterEach, expect, it, vi } from 'vitest'
import { applyTitleBar, compactTitleBar } from './desktop-bridge'

afterEach(() => vi.unstubAllGlobals())

function page(zoomFactor?: () => number) {
  const setProperty = vi.fn()
  const compact = vi.fn()
  const listeners: (() => void)[] = []
  vi.stubGlobal('document', { documentElement: { dataset: {}, style: { setProperty } } })
  vi.stubGlobal('window', {
    antumi: { platform: 'darwin', onFullScreenChange: vi.fn(), compactTitleBar: compact, zoomFactor },
    addEventListener: (_type: string, listener: () => void) => listeners.push(listener)
  })
  return { setProperty, compact, resize: () => listeners.forEach((listener) => listener()) }
}

it('tells the stylesheet and main of a new zoom, and of nothing on a plain resize', () => {
  let zoom = 0.76
  const f = page(() => zoom)
  applyTitleBar()
  expect(f.setProperty).toHaveBeenLastCalledWith('--window-zoom', '0.76')
  compactTitleBar(true)
  f.compact.mockClear()
  f.resize()
  expect(f.compact).not.toHaveBeenCalled()
  zoom = 1.2
  f.resize()
  expect(f.setProperty).toHaveBeenLastCalledWith('--window-zoom', '1.2')
  expect(f.compact).toHaveBeenCalledExactlyOnceWith(true)
})

it('leaves the layout as it is with a preload that does not tell the zoom', () => {
  const f = page()
  applyTitleBar()
  f.resize()
  expect(f.setProperty).not.toHaveBeenCalled()
})
