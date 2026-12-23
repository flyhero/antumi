import { describe, expect, it, vi } from 'vitest'
import { applyViewport, applyViewportScale, deviceOf, fitViewport, viewportScale, type ViewportWebContents } from './viewport'

describe('fitViewport', () => {
  const panel = { x: 100, y: 50, width: 1000, height: 700 }

  it('fills the panel while the tab follows it', () => {
    expect(fitViewport(panel, null)).toEqual(panel)
  })

  it('centres a page smaller than the panel at its own size', () => {
    expect(fitViewport(panel, { width: 390, height: 844 })).toEqual({ x: 100 + Math.round((1000 - 323) / 2), y: 50, width: 323, height: 700 })
    expect(fitViewport(panel, { width: 400, height: 300 })).toEqual({ x: 400, y: 250, width: 400, height: 300 })
  })

  it('scales a page larger than the panel down to fit, keeping its aspect', () => {
    const fitted = fitViewport(panel, { width: 1920, height: 1080 })
    expect(fitted.width).toBe(1000)
    expect(fitted.height).toBe(563)
    expect(fitted.y).toBe(50 + Math.round((700 - 563) / 2))
  })

  it('keeps an empty panel rectangle untouched instead of expanding it', () => {
    const empty = { x: 10, y: 20, width: 0, height: 0 }
    expect(fitViewport(empty, { width: 1920, height: 1080 })).toEqual(empty)
  })
})

describe('viewportScale', () => {
  const panel = { x: 0, y: 0, width: 640, height: 480 }

  it('returns 1 when following the panel, when the page fits, or when the panel has no area', () => {
    expect(viewportScale(panel, null)).toBe(1)
    expect(viewportScale(panel, { width: 400, height: 300 })).toBe(1)
    expect(viewportScale({ x: 0, y: 0, width: 0, height: 480 }, { width: 1920, height: 1080 })).toBe(1)
  })

  it('matches the smaller ratio along width and height for oversized viewports', () => {
    expect(viewportScale(panel, { width: 1920, height: 1080 })).toBeCloseTo(640 / 1920)
    expect(viewportScale(panel, { width: 768, height: 1024 })).toBeCloseTo(480 / 1024)
  })
})

describe('deviceOf', () => {
  it('reads a phone, a tablet or a desktop off the width', () => {
    expect(deviceOf(null)).toBe('desktop')
    expect(deviceOf({ width: 390, height: 844 })).toBe('phone')
    expect(deviceOf({ width: 768, height: 1024 })).toBe('tablet')
    expect(deviceOf({ width: 1280, height: 800 })).toBe('desktop')
    expect(deviceOf({ width: 1920, height: 1080 })).toBe('desktop')
  })
})

describe('applyViewport and applyViewportScale', () => {
  function fakeContents(url = 'https://example.com') {
    const commands: [string, unknown][] = []
    const reload = vi.fn()
    const attach = vi.fn()
    const contents: ViewportWebContents = {
      debugger: {
        isAttached: () => true,
        attach,
        sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
          commands.push([method, params])
          return {}
        })
      },
      getURL: () => url,
      reload
    }
    return { contents, commands, reload }
  }

  it('passes display scale to Emulation.setDeviceMetricsOverride and normalizes out-of-range values to 1', async () => {
    const { contents, commands, reload } = fakeContents()
    await applyViewport(contents, { width: 1920, height: 1080 }, null, 0.25)
    expect(commands[0]).toEqual([
      'Emulation.setDeviceMetricsOverride',
      { width: 1920, height: 1080, deviceScaleFactor: 0, mobile: false, scale: 0.25 }
    ])
    expect(reload).not.toHaveBeenCalled()

    commands.length = 0
    await applyViewport(contents, { width: 1280, height: 800 }, { width: 1920, height: 1080 }, 1.5)
    expect(commands[0]).toEqual([
      'Emulation.setDeviceMetricsOverride',
      { width: 1280, height: 800, deviceScaleFactor: 0, mobile: false, scale: 1 }
    ])
  })

  it('updates only device metrics on applyViewportScale without touching user-agent or reloading', async () => {
    const { contents, commands, reload } = fakeContents()
    await applyViewportScale(contents, { width: 768, height: 1024 }, 0.4)
    expect(commands).toEqual([
      ['Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 0, mobile: true, scale: 0.4 }]
    ])
    expect(reload).not.toHaveBeenCalled()
  })
})
