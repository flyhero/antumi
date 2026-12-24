import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWindow } from './window-store'
import { usePreferences } from './preferences'
import { closesSettings, MODAL_OVERLAY_SELECTOR, modalOverlayOpen, replyQuoteOwns, runShortcutChord, SHORTCUT_PLATFORM } from './panel-shortcuts'
import { ownsShortcut } from './components/ChatFind'
import { TEST_HOST, testCore } from './test-host'

const primary = (key: string, code: string) => ({ key, code, metaKey: SHORTCUT_PLATFORM === 'darwin', ctrlKey: SHORTCUT_PLATFORM !== 'darwin', altKey: false, shiftKey: false })

class FakeElement extends EventTarget {
  constructor(
    private readonly selectors: readonly string[] = [],
    private readonly attrs: Readonly<Record<string, string>> = {},
    private readonly visible = true
  ) {
    super()
  }

  getClientRects() {
    return this.visible ? [{}] : []
  }

  getAttribute(name: string) {
    return this.attrs[name] ?? null
  }

  closest(selector: string) {
    const parts = selector.split(',').map((part) => part.trim())
    return parts.some((part) => this.selectors.includes(part)) ? this : null
  }
}

function stubDocument(entries: Readonly<Record<string, readonly FakeElement[]>>): void {
  vi.stubGlobal('Element', FakeElement)
  vi.stubGlobal('document', {
    querySelector(selector: string) {
      return entries[selector]?.[0] ?? null
    },
    querySelectorAll(selector: string) {
      return entries[selector] ?? []
    }
  })
}

beforeEach(() => {
  vi.stubGlobal('location', { hash: '' })
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  usePreferences.setState(usePreferences.getInitialState(), true)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a chord pressed outside the window', () => {
  it('in a panel\'s own window, goes to the main one but for the files it finds itself', () => {
    const forwardPanelShortcut = vi.fn()
    vi.stubGlobal('window', { antumi: { forwardPanelShortcut } })
    stubDocument({})
    vi.stubGlobal('HTMLInputElement', FakeElement)
    vi.stubGlobal('location', { hash: '#panel-files' })
    expect(runShortcutChord(TEST_HOST, primary('k', 'KeyK'))).toBe(true)
    expect(useWindow.getState().search).toBe('files')
    expect(runShortcutChord(TEST_HOST, primary(',', 'Comma'))).toBe(true)
    expect(useWindow.getState().settingsOpen).toBe(false)
    expect(forwardPanelShortcut).toHaveBeenCalledWith({ action: 'open-settings', addressFocused: false })
  })

  it('runs the app shortcut it matches', () => {
    expect(runShortcutChord(TEST_HOST, primary('k', 'KeyK'))).toBe(true)
    expect(useWindow.getState().search).toBe('all')
    expect(runShortcutChord(TEST_HOST, primary(',', 'Comma'))).toBe(true)
    expect(useWindow.getState().settingsOpen).toBe(true)
  })

  it('does nothing for a chord that matches none', () => {
    const before = testCore.getState()
    const shown = useWindow.getState()
    expect(runShortcutChord(TEST_HOST, { key: 'q', code: 'KeyQ', metaKey: false, ctrlKey: false, altKey: true, shiftKey: true })).toBe(false)
    expect(runShortcutChord(TEST_HOST, { key: 'k', code: 'KeyK', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false)
    expect(testCore.getState()).toBe(before)
    expect(useWindow.getState()).toBe(shown)
  })

  it('does not toggle the hidden sidebar while settings are open', () => {
    useWindow.setState({ settingsOpen: true })
    const collapsed = usePreferences.getState().sidebarMenuCollapsed
    expect(runShortcutChord(TEST_HOST, primary('b', 'KeyB'))).toBe(false)
    expect(usePreferences.getState().sidebarMenuCollapsed).toBe(collapsed)
    expect(runShortcutChord(TEST_HOST, primary(',', 'Comma'))).toBe(true)
    expect(useWindow.getState().settingsOpen).toBe(false)
  })
})

describe('overlay shortcut guards and Esc in settings', () => {
  it('ignores non-modal floating boxes while blocking shortcuts under modal dialogs', () => {
    stubDocument({})
    expect(modalOverlayOpen()).toBe(false)
    expect(runShortcutChord(TEST_HOST, primary('k', 'KeyK'))).toBe(true)

    useWindow.setState({ search: null })
    stubDocument({ [MODAL_OVERLAY_SELECTOR]: [new FakeElement()] })
    expect(modalOverlayOpen()).toBe(true)
    expect(runShortcutChord(TEST_HOST, primary('k', 'KeyK'))).toBe(false)
    expect(useWindow.getState().search).toBeNull()
  })

  it('yields Mod+L to a visible reply selection quote box without blocking other app shortcuts', () => {
    stubDocument({ '[data-quote-chord]': [new FakeElement()] })
    expect(replyQuoteOwns(primary('l', 'KeyL'))).toBe(true)
    expect(runShortcutChord(TEST_HOST, primary('l', 'KeyL'))).toBe(false)
    expect(runShortcutChord(TEST_HOST, primary('k', 'KeyK'))).toBe(true)
    expect(useWindow.getState().search).toBe('all')
  })

  it('allows chat find on selected prose with a non-modal selection box, but not inside the box input or under a modal', () => {
    const scope = { getClientRects: () => ({ length: 1 }) }
    stubDocument({})
    expect(ownsShortcut(scope, new FakeElement([]))).toBe(true)
    expect(ownsShortcut(scope, new FakeElement(['[role="dialog"]']))).toBe(false)

    stubDocument({ [MODAL_OVERLAY_SELECTOR]: [new FakeElement()] })
    expect(ownsShortcut(scope, new FakeElement([]))).toBe(false)
  })

  it('keeps settings open on Esc when a sub-dialog or text field owns Escape, but still closes from toggles and sliders', () => {
    useWindow.setState({ settingsOpen: true })
    stubDocument({})
    expect(closesSettings({ defaultPrevented: false, target: new FakeElement([]) })).toBe(true)
    expect(closesSettings({ defaultPrevented: false, target: new FakeElement(['input'], { type: 'checkbox' }) })).toBe(true)
    expect(closesSettings({ defaultPrevented: false, target: new FakeElement(['input'], { type: 'radio' }) })).toBe(true)
    expect(closesSettings({ defaultPrevented: false, target: new FakeElement(['input'], { type: 'range' }) })).toBe(true)
    expect(closesSettings({ defaultPrevented: false, target: new FakeElement(['input'], { type: 'search' }) })).toBe(false)
    expect(closesSettings({ defaultPrevented: false, target: new FakeElement(['input']) })).toBe(false)

    stubDocument({ [MODAL_OVERLAY_SELECTOR]: [new FakeElement()] })
    expect(closesSettings({ defaultPrevented: false, target: new FakeElement([]) })).toBe(false)
  })
})
