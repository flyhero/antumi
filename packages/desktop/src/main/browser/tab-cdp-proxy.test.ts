import { describe, expect, it } from 'vitest'
import { scaleCdpInputParams } from './tab-cdp-proxy'

describe('scaleCdpInputParams', () => {
  it('scales mouse and drag coordinates without altering wheel deltas', () => {
    expect(scaleCdpInputParams('Input.dispatchMouseEvent', { type: 'mousePressed', x: 1800, y: 900, button: 'left' }, 0.25))
      .toEqual({ type: 'mousePressed', x: 450, y: 225, button: 'left' })
    expect(scaleCdpInputParams('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 960, y: 540, deltaX: 0, deltaY: 400 }, 0.5))
      .toEqual({ type: 'mouseWheel', x: 480, y: 270, deltaX: 0, deltaY: 400 })
    expect(scaleCdpInputParams('Input.dispatchDragEvent', { type: 'dragOver', x: 800, y: 400 }, 0.5))
      .toEqual({ type: 'dragOver', x: 400, y: 200 })
  })

  it('scales touch points for Input.dispatchTouchEvent', () => {
    expect(scaleCdpInputParams('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: 300, y: 600, id: 1 }, { x: 400, y: 800, id: 2 }]
    }, 0.5)).toEqual({
      type: 'touchStart',
      touchPoints: [{ x: 150, y: 300, id: 1 }, { x: 200, y: 400, id: 2 }]
    })
  })

  it('leaves non-input commands and unscaled or invalid scale factors untouched', () => {
    const mouse = { type: 'mouseMoved', x: 100, y: 200 }
    expect(scaleCdpInputParams('Input.dispatchMouseEvent', mouse, 1)).toBe(mouse)
    expect(scaleCdpInputParams('Input.dispatchMouseEvent', mouse, 0)).toBe(mouse)
    expect(scaleCdpInputParams('Input.dispatchMouseEvent', mouse, 1.5)).toBe(mouse)
    const capture = { format: 'jpeg', clip: { x: 100, y: 200, width: 50, height: 50 } }
    expect(scaleCdpInputParams('Page.captureScreenshot', capture, 0.25)).toBe(capture)
  })
})
