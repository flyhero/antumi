import { describe, expect, it, vi } from 'vitest'
import { attachTabStripWheelScroll, scrollActiveTabIntoView, scrollTabStripByWheel } from './tab-strip-scroll'

class FakeWheelEvent extends Event {
  readonly deltaX: number
  readonly deltaY: number
  readonly deltaMode: number
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  constructor({ deltaX = 0, deltaY = 0, deltaMode = 0, ctrlKey = false, metaKey = false }: {
    deltaX?: number
    deltaY?: number
    deltaMode?: number
    ctrlKey?: boolean
    metaKey?: boolean
  } = {}) {
    super('wheel', { cancelable: true })
    this.deltaX = deltaX
    this.deltaY = deltaY
    this.deltaMode = deltaMode
    this.ctrlKey = ctrlKey
    this.metaKey = metaKey
  }
}

function stripState(overrides: { scrollLeft?: number; scrollWidth?: number; clientWidth?: number } = {}) {
  return { scrollLeft: 0, scrollWidth: 500, clientWidth: 200, ...overrides }
}

function wheelEvent(overrides: Partial<{
  deltaX: number
  deltaY: number
  deltaMode: number
  ctrlKey: boolean
  metaKey: boolean
  defaultPrevented: boolean
}> = {}) {
  return {
    deltaX: 0,
    deltaY: 100,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    defaultPrevented: false,
    preventDefault: vi.fn(),
    ...overrides
  }
}

describe('scrollTabStripByWheel', () => {
  it('scrolls horizontally on vertical mouse wheel and prevents default', () => {
    const strip = stripState({ scrollLeft: 40 })
    const down = wheelEvent({ deltaY: 100 })
    expect(scrollTabStripByWheel(strip, down)).toBe(true)
    expect(strip.scrollLeft).toBe(140)
    expect(down.preventDefault).toHaveBeenCalledOnce()

    const up = wheelEvent({ deltaY: -80 })
    expect(scrollTabStripByWheel(strip, up)).toBe(true)
    expect(strip.scrollLeft).toBe(60)
    expect(up.preventDefault).toHaveBeenCalledOnce()
  })

  it('clamps to scroll bounds and ignores wheel ticks past the edges', () => {
    const strip = stripState({ scrollLeft: 260, scrollWidth: 500, clientWidth: 200 })
    const toEnd = wheelEvent({ deltaY: 100 })
    expect(scrollTabStripByWheel(strip, toEnd)).toBe(true)
    expect(strip.scrollLeft).toBe(300)
    expect(toEnd.preventDefault).toHaveBeenCalledOnce()

    const pastEnd = wheelEvent({ deltaY: 100 })
    expect(scrollTabStripByWheel(strip, pastEnd)).toBe(false)
    expect(strip.scrollLeft).toBe(300)
    expect(pastEnd.preventDefault).not.toHaveBeenCalled()

    strip.scrollLeft = 0
    const pastStart = wheelEvent({ deltaY: -100 })
    expect(scrollTabStripByWheel(strip, pastStart)).toBe(false)
    expect(strip.scrollLeft).toBe(0)
    expect(pastStart.preventDefault).not.toHaveBeenCalled()
  })

  it('does nothing when all tabs fit without horizontal overflow', () => {
    const strip = stripState({ scrollWidth: 200, clientWidth: 200 })
    const event = wheelEvent({ deltaY: 100 })
    expect(scrollTabStripByWheel(strip, event)).toBe(false)
    expect(strip.scrollLeft).toBe(0)
    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('leaves horizontal swipes, Shift+wheel, zoom gestures, and handled events alone', () => {
    for (const overrides of [
      { deltaX: 100, deltaY: 0 },
      { deltaX: -60, deltaY: 40 },
      { deltaX: 50, deltaY: 50 },
      { deltaY: 0 },
      { deltaY: 100, ctrlKey: true },
      { deltaY: 100, metaKey: true },
      { deltaY: 100, defaultPrevented: true }
    ]) {
      const strip = stripState({ scrollLeft: 50 })
      const event = wheelEvent(overrides)
      expect(scrollTabStripByWheel(strip, event)).toBe(false)
      expect(strip.scrollLeft).toBe(50)
      expect(event.preventDefault).not.toHaveBeenCalled()
    }
  })

  it('converts line and page wheel delta modes to pixels', () => {
    const strip = stripState({ scrollLeft: 0, scrollWidth: 800, clientWidth: 200 })
    const lineEvent = wheelEvent({ deltaY: 3, deltaMode: 1 })
    expect(scrollTabStripByWheel(strip, lineEvent)).toBe(true)
    expect(strip.scrollLeft).toBe(96)

    const pageEvent = wheelEvent({ deltaY: 1, deltaMode: 2 })
    expect(scrollTabStripByWheel(strip, pageEvent)).toBe(true)
    expect(strip.scrollLeft).toBe(296)
  })
})

describe('attachTabStripWheelScroll', () => {
  it('registers a non-passive wheel listener and removes it on cleanup', () => {
    const target = new EventTarget()
    const addSpy = vi.spyOn(target, 'addEventListener')
    const element = Object.assign(target, { scrollLeft: 0, scrollWidth: 500, clientWidth: 200 })

    const detach = attachTabStripWheelScroll(element)
    expect(addSpy).toHaveBeenCalledWith('wheel', expect.any(Function), { passive: false })

    const first = new FakeWheelEvent({ deltaY: 120 })
    element.dispatchEvent(first)
    expect(element.scrollLeft).toBe(120)
    expect(first.defaultPrevented).toBe(true)

    element.dispatchEvent(new Event('wheel'))
    expect(element.scrollLeft).toBe(120)

    detach()
    const afterDetach = new FakeWheelEvent({ deltaY: 120 })
    element.dispatchEvent(afterDetach)
    expect(element.scrollLeft).toBe(120)
    expect(afterDetach.defaultPrevented).toBe(false)
  })
})

describe('scrollActiveTabIntoView', () => {
  it('scrolls the active tab into view with nearest alignment', () => {
    const scrollIntoView = vi.fn()
    const querySelector = vi.fn(() => ({ scrollIntoView }))
    expect(scrollActiveTabIntoView({ querySelector })).toBe(true)
    expect(querySelector).toHaveBeenCalledWith('[data-active], [role="tab"][aria-selected="true"]')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  })

  it('returns false when no strip or active tab is present', () => {
    expect(scrollActiveTabIntoView(null)).toBe(false)
    expect(scrollActiveTabIntoView({ querySelector: () => null })).toBe(false)
    expect(scrollActiveTabIntoView({ querySelector: () => ({}) })).toBe(false)
  })
})
