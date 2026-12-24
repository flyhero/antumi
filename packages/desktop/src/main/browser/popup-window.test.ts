import { describe, expect, it } from 'vitest'
import { opensAsPopup, opensAsWindow, popupBounds, popupTitle, popupWindowOptions } from './popup-window'

const workArea = { x: 0, y: 0, width: 1440, height: 900 }

describe('what a page opens', () => {
  it('takes a window that asked for a size or a new window, and a tab for a link', () => {
    expect(opensAsPopup({ disposition: 'new-window', features: '' })).toBe(true)
    expect(opensAsPopup({ disposition: 'foreground-tab', features: 'width=500,height=600' })).toBe(true)
    expect(opensAsPopup({ disposition: 'foreground-tab', features: '' })).toBe(false)
    expect(opensAsPopup({ disposition: 'background-tab', features: '' })).toBe(false)
  })
  it('opens a window for the user\'s click or an agent acting in the tab on show, and a tab otherwise', () => {
    const popup = { disposition: 'foreground-tab' as const, features: 'width=500,height=600' }
    expect(opensAsWindow(popup, { byUser: true, agentActing: false, shown: true })).toBe(true)
    expect(opensAsWindow(popup, { byUser: false, agentActing: true, shown: true })).toBe(true)
    expect(opensAsWindow(popup, { byUser: false, agentActing: true, shown: false })).toBe(false)
    expect(opensAsWindow(popup, { byUser: false, agentActing: false, shown: true })).toBe(false)
    expect(opensAsWindow({ disposition: 'foreground-tab', features: '' }, { byUser: true, agentActing: true, shown: true })).toBe(false)
  })
})

describe('where a popup goes', () => {
  it('uses the size and place the page asked for', () => {
    expect(popupBounds('width=500,height=600,left=120,top=80', null, workArea)).toEqual({ x: 120, y: 80, width: 500, height: 600 })
  })

  it('centres on the window that opened it when the page asked for no place', () => {
    const parent = { x: 200, y: 100, width: 1000, height: 700 }
    expect(popupBounds('width=500,height=600', parent, workArea)).toEqual({ x: 450, y: 150, width: 500, height: 600 })
  })

  it('gives a page that asked for no size a sign-in sized window, and keeps it on the display', () => {
    const parent = { x: 600, y: 300, width: 1000, height: 700 }
    const bounds = popupBounds('', parent, workArea)
    expect(bounds.width).toBe(520)
    expect(bounds.height).toBe(640)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(workArea.width)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(workArea.height)
    expect(popupBounds('width=100,height=100', null, workArea)).toMatchObject({ width: 320, height: 320 })
  })
})

describe('the window a popup gets', () => {
  it('stays in the tab session and in the app, whatever the page asked for', () => {
    const options = popupWindowOptions({
      inherited: { title: 'Sign in', frame: false, alwaysOnTop: true, closable: false, webPreferences: { partition: 'persist:other', nodeIntegration: true } },
      features: 'width=500,height=600',
      parent: { x: 0, y: 0, width: 1440, height: 900 },
      workArea,
      partition: 'persist:antumi-browser'
    })
    expect(options).toMatchObject({ width: 500, height: 600, x: 470, y: 150, show: false })
    for (const name of ['title', 'frame', 'alwaysOnTop', 'closable']) expect(options).not.toHaveProperty(name)
    expect(options.webPreferences).toMatchObject({ partition: 'persist:antumi-browser', sandbox: true, contextIsolation: true, nodeIntegration: false })
  })
})

describe('what a popup is called', () => {
  it('goes by the site in it', () => {
    expect(popupTitle('https://login.example.com', 'https://login.example.com/oauth?next=1')).toBe('https://login.example.com')
    // Written by its opener, or sandboxed by its server.
    expect(popupTitle('https://shop.example', 'about:blank')).toBe('https://shop.example')
    expect(popupTitle('null', 'https://sandboxed.example/page')).toBe('https://sandboxed.example')
    expect(popupTitle('null', 'about:blank')).toBe('about:blank')
  })
})
