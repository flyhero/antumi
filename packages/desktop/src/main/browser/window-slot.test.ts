import { describe, expect, it } from 'vitest'
import type { Rectangle } from 'electron'
import { WindowSlot, type SlotWindow } from './window-slot'

function fakeWindow(): SlotWindow & {
  views: { setBounds(bounds: Rectangle): void; setVisible(visible: boolean): void }[]
  sent: [string, unknown][]
  focused: () => number
  close(): void
  destroy(): void
  destroyContents(): void
  minimize(minimized: boolean): void
} {
  const views: { setBounds(bounds: Rectangle): void; setVisible(visible: boolean): void }[] = []
  const sent: [string, unknown][] = []
  let focused = 0
  let minimized = false
  let destroyed = false
  let contentsDestroyed = false
  const onClosed: (() => void)[] = []
  const webContents: SlotWindow['webContents'] = {
    isDestroyed: () => contentsDestroyed,
    send(channel, payload) {
      if (contentsDestroyed) throw new TypeError('Object has been destroyed')
      sent.push([channel, payload])
    },
    focus() {
      if (contentsDestroyed) throw new TypeError('Object has been destroyed')
      focused += 1
    }
  }
  const contentView: SlotWindow['contentView'] = {
    get children() { return views },
    addChildView(view) { views.push(view) },
    removeChildView(view) {
      const index = views.indexOf(view)
      if (index >= 0) views.splice(index, 1)
    }
  }
  const window: SlotWindow = {
    isDestroyed: () => destroyed,
    isVisible: () => true,
    isMinimized: () => minimized,
    get contentView() {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return contentView
    },
    get webContents() {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return webContents
    },
    once(_event, listener) { onClosed.push(listener) }
  }
  return Object.assign(window, {
    views,
    sent,
    focused: () => focused,
    close: () => { for (const listener of onClosed.splice(0)) listener() },
    destroy: () => { destroyed = true; contentsDestroyed = true },
    destroyContents: () => { contentsDestroyed = true },
    minimize: (next: boolean) => { minimized = next }
  })
}

function page(bounds: Rectangle | null = null, webContents?: { capturePage(rect?: Rectangle): Promise<{ isEmpty(): boolean; toJPEG(quality: number): Buffer }> }) {
  return { bounds, visible: true, setBounds(next: Rectangle) { this.bounds = next }, setVisible(next: boolean) { this.visible = next }, ...(webContents ? { webContents } : {}) }
}

describe('window slot', () => {
  it('moves the page into the window that asked, and ignores the one that let go', () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const browser = fakeWindow()
    const view = page()
    slot.attachWindow(main)
    slot.setBounds(main, { x: 1, y: 2, width: 300, height: 200 })
    slot.show(main, 'tab', view, null)
    expect(main.views).toEqual([view])
    slot.setBounds(browser, { x: 4, y: 5, width: 800, height: 600 })
    slot.show(browser, 'tab', view, null)
    expect(main.views).toEqual([])
    expect(browser.views).toEqual([view])
    expect(view.bounds).toEqual({ x: 4, y: 5, width: 800, height: 600 })
    slot.show(main, null, null, null)
    expect(browser.views).toEqual([view])
  })

  it('on macOS, rests a tab off the panel hidden in the main window, and lets it out while the agent works there', () => {
    const slot = new WindowSlot(true)
    const main = fakeWindow()
    const browser = fakeWindow()
    const [first, second] = [page(), page()]
    slot.attachWindow(main)
    slot.setBounds(main, { x: 0, y: 0, width: 300, height: 200 })
    slot.rest(first)
    slot.rest(second)
    expect(main.views).toEqual([first, second])
    expect([first.visible, second.visible]).toEqual([false, false])
    slot.show(main, 'first', first, null)
    expect(first.visible).toBe(true)
    slot.wake(second)
    expect(main.views).toEqual([first])
    slot.rest(second)
    expect(main.views).toEqual([first, second])
    expect(second.visible).toBe(false)
    // Shown in the browser's own window, it leaves the main one, and comes back when let go.
    slot.setBounds(browser, { x: 0, y: 0, width: 800, height: 600 })
    slot.show(browser, 'first', first, null)
    expect([main.views, browser.views]).toEqual([[second], [first]])
    slot.show(browser, null, null, null)
    expect([main.views, browser.views]).toEqual([[second, first], []])
    expect(first.visible).toBe(false)
    slot.release(second)
    expect(main.views).toEqual([first])
  })

  it('on macOS, lets the tab on show paint out of every window while the agent works under a dialog', () => {
    const slot = new WindowSlot(true)
    const main = fakeWindow()
    const view = page()
    slot.attachWindow(main)
    slot.setBounds(main, { x: 0, y: 0, width: 300, height: 200 })
    slot.rest(view)
    slot.show(main, 'tab', view, null)
    slot.setOccluded(main, true)
    expect([main.views, view.visible]).toEqual([[view], false])
    slot.wake(view)
    expect([main.views, view.visible]).toEqual([[], true])
    // Still covered when the agent is done: back to resting hidden.
    slot.rest(view)
    expect([main.views, view.visible]).toEqual([[view], false])
    // Covered while the agent works, then uncovered: the panel gets it back.
    slot.setOccluded(main, false)
    slot.wake(view)
    slot.setOccluded(main, true)
    expect([main.views, view.visible]).toEqual([[], true])
    slot.setOccluded(main, false)
    expect([main.views, view.visible]).toEqual([[view], true])
    slot.rest(view)
    expect([main.views, view.visible]).toEqual([[view], true])
  })

  it('on macOS, puts the tab back in the panel when the dialog goes before the agent is done', () => {
    const slot = new WindowSlot(true)
    const main = fakeWindow()
    const browser = fakeWindow()
    const view = page()
    slot.attachWindow(main)
    slot.setBounds(browser, { x: 0, y: 0, width: 800, height: 600 })
    slot.rest(view)
    slot.show(browser, 'tab', view, null)
    slot.setOccluded(browser, true)
    slot.wake(view)
    expect([main.views, browser.views, view.visible]).toEqual([[], [], true])
    slot.setOccluded(browser, false)
    slot.rest(view)
    expect([main.views, browser.views, view.visible]).toEqual([[], [view], true])
  })

  // Out of every window a view gets no mouse input off macOS (#442).
  it('elsewhere, keeps the tab the agent works in hidden in a window', () => {
    const slot = new WindowSlot(false)
    const main = fakeWindow()
    const browser = fakeWindow()
    const [first, second] = [page(), page()]
    slot.attachWindow(main)
    slot.rest(first)
    slot.rest(second)
    slot.wake(second)
    expect([main.views, second.visible]).toEqual([[first, second], false])
    slot.rest(second)
    expect(main.views).toEqual([first, second])
    // The tab on show, covered by a dialog while the agent works in it.
    slot.setBounds(browser, { x: 0, y: 0, width: 800, height: 600 })
    slot.show(browser, 'first', first, null)
    slot.wake(first)
    slot.setOccluded(browser, true)
    expect([main.views, browser.views, first.visible]).toEqual([[second, first], [], false])
    slot.setOccluded(browser, false)
    expect([main.views, browser.views, first.visible]).toEqual([[second], [first], true])
    slot.rest(first)
    expect([main.views, browser.views]).toEqual([[second], [first]])
    // Taken off the panel while the agent works: back to the main window, hidden.
    slot.wake(first)
    slot.show(browser, null, null, null)
    expect([main.views, browser.views, first.visible]).toEqual([[second, first], [], false])
  })

  it('returns keyboard focus to the app renderer when a native tab is shown', () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const view = page()
    slot.attachWindow(main)
    slot.setBounds(main, { x: 8, y: 9, width: 100, height: 80 })
    slot.show(main, 'tab', view, null)
    expect(main.focused()).toBe(1)
  })

  it('keeps a rectangle that arrived before the page was claimed', () => {
    const slot = new WindowSlot()
    const browser = fakeWindow()
    const view = page()
    slot.setBounds(browser, { x: 8, y: 9, width: 100, height: 80 })
    slot.show(browser, 'tab', view, null)
    expect(view.bounds).toEqual({ x: 8, y: 9, width: 100, height: 80 })
  })

  it('sends page focus to the window showing it, and app shortcuts to the main window', () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const browser = fakeWindow()
    slot.attachWindow(main)
    slot.show(browser, 'tab', page(), null)
    slot.sendToRenderer('antumi:browser-focused', { tabId: 'tab', focused: true })
    slot.sendToRenderer('antumi:browser-shortcut', { kind: 'toggle-files' })
    expect(browser.sent).toEqual([['antumi:browser-focused', { tabId: 'tab', focused: true }]])
    expect(main.sent).toEqual([['antumi:browser-shortcut', { kind: 'toggle-files' }]])
    slot.focusApp()
    expect(browser.focused()).toBe(2)
  })

  it('ignores focus and renderer sends once a closing window or its webContents is destroyed', () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const browser = fakeWindow()
    slot.attachWindow(main)
    slot.show(browser, 'tab', page(), null)

    // Detaching a standalone browser window can destroy its webContents and blur the view before closed fires.
    browser.destroyContents()
    expect(() => slot.sendToRenderer('antumi:browser-focused', { tabId: 'tab', focused: false })).not.toThrow()
    expect(() => slot.focusApp()).not.toThrow()
    expect(main.sent).toEqual([])
    expect(main.focused()).toBe(0)

    // Shortcuts still reach the live main window while the host window is torn down.
    browser.destroy()
    expect(() => slot.sendToRenderer('antumi:browser-focused', { tabId: 'tab', focused: false })).not.toThrow()
    slot.sendToRenderer('antumi:browser-shortcut', { kind: 'toggle-files' })
    expect(main.sent).toEqual([['antumi:browser-shortcut', { kind: 'toggle-files' }]])

    // When main's webContents or window is destroyed before closed runs, shortcuts fall back only to a live host and never throw.
    const other = fakeWindow()
    slot.show(other, 'tab', page(), null)
    main.destroyContents()
    slot.sendToRenderer('antumi:browser-shortcut', { kind: 'toggle-terminal' })
    expect(other.sent).toEqual([['antumi:browser-shortcut', { kind: 'toggle-terminal' }]])
    main.destroy()
    slot.sendToRenderer('antumi:browser-shortcut', { kind: 'toggle-files' })
    expect(other.sent).toEqual([
      ['antumi:browser-shortcut', { kind: 'toggle-terminal' }],
      ['antumi:browser-shortcut', { kind: 'toggle-files' }]
    ])
    other.destroy()
    expect(() => slot.sendToRenderer('antumi:browser-shortcut', { kind: 'toggle-terminal' })).not.toThrow()
    expect(() => slot.focusApp()).not.toThrow()
  })

  it('re-parks a live tab in the main window when a destroyed standalone window emits closed', () => {
    const slot = new WindowSlot(false)
    const main = fakeWindow()
    const browser = fakeWindow()
    const view = page()
    slot.attachWindow(main)
    slot.rest(view)
    slot.setBounds(browser, { x: 0, y: 0, width: 800, height: 600 })
    slot.show(browser, 'tab', view, null)
    expect([main.views, browser.views, view.visible]).toEqual([[], [view], true])

    // Electron marks a closing window destroyed before emitting closed.
    browser.destroy()
    browser.close()
    expect(slot.shownTabId()).toBeNull()
    expect([main.views, view.visible]).toEqual([[view], false])
    slot.wake(view)
    expect([main.views, view.visible]).toEqual([[view], false])
  })

  it('keeps an awake tab painting out of window on macOS and ignores stale closed from a previous host', () => {
    const slot = new WindowSlot(true)
    const main = fakeWindow()
    const first = fakeWindow()
    const second = fakeWindow()
    const view = page()
    slot.attachWindow(main)
    slot.rest(view)
    slot.setBounds(first, { x: 0, y: 0, width: 800, height: 600 })
    slot.setBounds(second, { x: 0, y: 0, width: 800, height: 600 })
    slot.show(first, 'tab', view, null)
    slot.show(second, 'tab', view, null)

    // A delayed closed event from the previous host must not clear the current host.
    first.destroy()
    first.close()
    expect(slot.shownTabId()).toBe('tab')
    expect(second.views).toEqual([view])

    slot.wake(view)
    second.destroy()
    second.close()
    expect(slot.shownTabId()).toBeNull()
    expect([main.views, view.visible]).toEqual([[], true])
  })

  it('drops the page when its window closes, not when the main window does', () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const browser = fakeWindow()
    const view = page()
    slot.attachWindow(main)
    slot.setBounds(browser, { x: 0, y: 0, width: 10, height: 10 })
    slot.show(browser, 'tab', view, null)
    main.close()
    expect(browser.views).toEqual([view])
    browser.close()
    expect(browser.views).toEqual([])
    expect(slot.shownTabId()).toBeNull()
  })

  it('counts the tab on show as on screen only while its window is up and uncovered', () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    slot.attachWindow(main)
    slot.setBounds(main, { x: 0, y: 0, width: 10, height: 10 })
    slot.show(main, 'tab', page(), null)
    expect(slot.visibleTabId()).toBe('tab')
    main.minimize(true)
    expect([slot.shownTabId(), slot.visibleTabId()]).toEqual(['tab', null])
    main.minimize(false)
    slot.setOccluded(main, true)
    expect(slot.visibleTabId()).toBeNull()
    slot.setOccluded(main, false)
    expect(slot.visibleTabId()).toBe('tab')
  })
})

describe('window slot snapshot', () => {
  it('hands back a still of the tab on show to the window showing it', async () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const fakeImage = { toJPEG: () => Buffer.from('show'), isEmpty: () => false }
    const view = page(null, { capturePage: async () => fakeImage })
    slot.attachWindow(main)
    slot.setBounds(main, { x: 0, y: 0, width: 300, height: 200 })
    slot.show(main, 'tab', view, null)
    await expect(slot.snapshot(main)).resolves.toEqual({ tabId: 'tab', image: `data:image/jpeg;base64,${Buffer.from('show').toString('base64')}` })
  })

  it('hands back nothing when the tab is on another window, the view cannot be captured, or the page is blank', async () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const browser = fakeWindow()
    const fakeImage = { toJPEG: () => Buffer.from('show'), isEmpty: () => false }
    const view = page(null, { capturePage: async () => fakeImage })
    slot.attachWindow(main)
    slot.setBounds(main, { x: 0, y: 0, width: 300, height: 200 })
    slot.show(main, 'tab', view, null)
    // Another window asked for the same view, so this one no longer shows it.
    slot.show(browser, 'tab', view, null)
    await expect(slot.snapshot(main)).resolves.toBeNull()
    await expect(slot.snapshot(browser)).resolves.toEqual({ tabId: 'tab', image: `data:image/jpeg;base64,${Buffer.from('show').toString('base64')}` })
    // A view without a webContents cannot be captured.
    const plain = page(null)
    slot.show(browser, 'tab', plain, null)
    await expect(slot.snapshot(browser)).resolves.toBeNull()
  })

  it('hands back nothing when the page is blank, or capturing it fails', async () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    slot.attachWindow(main)
    slot.setBounds(main, { x: 0, y: 0, width: 300, height: 200 })
    const blankImage = { toJPEG: () => Buffer.alloc(0), isEmpty: () => true }
    slot.show(main, 'tab', page(null, { capturePage: async () => blankImage }), null)
    await expect(slot.snapshot(main)).resolves.toBeNull()
    slot.show(main, 'tab', page(null, { capturePage: async () => { throw new Error('cannot capture') } }), null)
    await expect(slot.snapshot(main)).resolves.toBeNull()
  })

  it('hands back the picture while a dialog hides the tab', async () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    slot.attachWindow(main)
    slot.setBounds(main, { x: 0, y: 0, width: 300, height: 200 })
    const fakeImage = { toJPEG: () => Buffer.from('show'), isEmpty: () => false }
    const view = page(null, { capturePage: async () => fakeImage })
    slot.show(main, 'tab', view, null)
    // A picture is still taken while the view is up; a dialog hides it, and then the view goes down.
    await expect(slot.snapshot(main)).resolves.toEqual({ tabId: 'tab', image: `data:image/jpeg;base64,${Buffer.from('show').toString('base64')}` })
    slot.setOccluded(main, true)
    // The native view is down, but the slot still knows the tab, so the picture is still there.
    await expect(slot.snapshot(main)).resolves.toEqual({ tabId: 'tab', image: `data:image/jpeg;base64,${Buffer.from('show').toString('base64')}` })
  })

  it('captures only the fitted rectangle for a held viewport so menus do not flash an oversized backdrop', async () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const fakeImage = { toJPEG: () => Buffer.from('held'), isEmpty: () => false }
    let capturedRect: Rectangle | undefined
    const view = page(null, {
      capturePage: async (rect) => {
        capturedRect = rect
        return fakeImage
      }
    })
    slot.attachWindow(main)
    slot.setBounds(main, { x: 100, y: 50, width: 640, height: 480 })
    slot.show(main, 'tab', view, { width: 1920, height: 1080 })
    await expect(slot.snapshot(main)).resolves.toEqual({ tabId: 'tab', image: `data:image/jpeg;base64,${Buffer.from('held').toString('base64')}` })
    expect(capturedRect).toEqual({ x: 0, y: 0, width: 640, height: 360 })
  })
})

describe('window slot viewport scale', () => {
  it('reports fitted scale as a held tab shows, resizes, moves windows, and skips empty bounds', () => {
    const slot = new WindowSlot()
    const main = fakeWindow()
    const browser = fakeWindow()
    const view = page()
    const events: [string, number][] = []
    slot.onViewportScale((tabId, scale) => events.push([tabId, scale]))
    slot.attachWindow(main)

    // Showing a held tab with bounds notifies the scale needed to fit it.
    slot.setBounds(main, { x: 0, y: 0, width: 640, height: 480 })
    slot.show(main, 'tab', view, { width: 1920, height: 1080 })
    expect(events).toEqual([['tab', 640 / 1920]])
    expect(slot.viewportScaleOf('tab')).toBeCloseTo(640 / 1920)
    expect(slot.viewportScaleOf('tab', { width: 1280, height: 800 })).toBeCloseTo(640 / 1280)
    expect(slot.viewportScaleOf('other', { width: 1920, height: 1080 })).toBe(1)

    // Resizing the panel updates the fitted scale; zero-area bounds are ignored.
    slot.setBounds(main, { x: 0, y: 0, width: 960, height: 600 })
    expect(events.at(-1)).toEqual(['tab', 960 / 1920])
    slot.setBounds(main, { x: 0, y: 0, width: 0, height: 0 })
    expect(events).toHaveLength(2)

    // Moving to a large separate window restores scale to 1.
    slot.setBounds(browser, { x: 0, y: 0, width: 2000, height: 1200 })
    slot.show(browser, 'tab', view, { width: 1920, height: 1080 })
    expect(events.at(-1)).toEqual(['tab', 1])

    // Returning to match-panel emits no further scale updates.
    slot.setViewport('tab', null)
    slot.setBounds(browser, { x: 0, y: 0, width: 800, height: 600 })
    expect(events).toHaveLength(3)
    expect(slot.viewportScaleOf('tab')).toBe(1)
  })
})