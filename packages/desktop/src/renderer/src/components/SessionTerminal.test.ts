import { container, elements, type FakeElement } from '../test-dom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Screen = { shown: string; type: (data: string) => void; options: { disableStdin?: boolean }; disposed: boolean }
const screens = vi.hoisted((): Screen[] => [])

vi.mock('./terminal-surface', () => ({
  createTerminalInstance: () => {
    let typed: (data: string) => void = () => {}
    const off = { dispose: () => {} }
    const screen: Screen = { shown: '', type: (data) => { if (!screen.options.disableStdin) typed(data) }, options: {}, disposed: false }
    screens.push(screen)
    const term = {
      cols: 80, rows: 24, options: screen.options,
      buffer: { active: { viewportY: 0, baseY: 0 } },
      parser: { registerCsiHandler: () => off, registerDcsHandler: () => off, registerOscHandler: () => off },
      open: () => {}, focus: () => {}, refresh: () => {}, scrollToBottom: () => {}, scrollToLine: () => {}, reset: () => { screen.shown = '' },
      write: (data: string, done?: () => void) => { screen.shown += data; done?.() },
      getSelection: () => '', hasSelection: () => false,
      onData: (listener: (data: string) => void) => { typed = listener; return off }, onSelectionChange: () => off, onScroll: () => off,
      dispose: () => { screen.disposed = true }
    }
    return { term, fit: { fit: () => {} } }
  },
  attachWebglRenderer: () => ({ active: () => true, dispose: () => {} }),
  followTerminalAppearance: () => () => {},
  registerShownTerminal: () => {},
  unregisterShownTerminal: () => {}
}))
vi.mock('./terminal-selection', () => ({ trackTerminalSelection: () => () => {}, terminalSelectionPlace: () => ({ x: 0, y: 0 }) }))

import { HostScope } from '../host-scope'
import { coreOf, hostKeys, removeHost } from '../hosts'
import { setLocale } from '../i18n'
import { BOX, connected, fakeCore, HERE, outOfReach } from '../test-two-hosts'
import { SessionTerminal } from './SessionTerminal'

const FIRST = 'first'
const SECOND = 'second'
const server = (said: string) => fakeCore({ 'sessions.attach': () => ({ buffer: said, bufferStart: 0, endOffset: said.length, exited: false }), 'sessions.write': () => ({ ok: true }), 'sessions.resize': () => ({ ok: true }), 'sessions.detach': () => ({ ok: true }) })
const settled = () => act(async () => { for (let turn = 0; turn < 10; turn++) await Promise.resolve() })

let node: FakeElement
let root: Root
const show = (sessionId: string) => act(() => root.render(createElement(HostScope, { host: BOX }, createElement(SessionTerminal, { key: sessionId, sessionId }))))
// The screen that is on the page, as opposed to one kept for later.
const drawn = () => elements(node, (each) => each.className === 'terminal').length
const note = () => elements(node, (each) => each.getAttribute('role') === 'status').map((each) => each.textContent)
const last = () => screens.at(-1)

beforeEach(() => {
  setLocale('en')
  screens.length = 0
  const place = container()
  node = place.node
  root = createRoot(place.element)
})
afterEach(() => {
  act(() => root.unmount())
  for (const host of hostKeys()) removeHost(host)
})

describe('a terminal of a computer out of reach', () => {
  it('keeps its last screen, says so and takes no input until the computer is back', async () => {
    const before = server('$ make\n')
    connected(HERE)
    connected(BOX, { rpc: before.rpc })
    show(FIRST)
    await settled()
    act(() => outOfReach(BOX))
    expect([drawn(), last()?.shown, note()]).toEqual([1, '$ make\n', ['Connection lost']])
    last()?.type('rm\r')
    expect(before.methods()).not.toContain('sessions.write')

    const after = server('$ make\nok\n')
    act(() => coreOf(BOX).setState({ rpc: after.rpc, connection: 'connected' }))
    await settled()
    expect([drawn(), last()?.shown, note()]).toEqual([1, '$ make\nok\n', []])
    last()?.type('ls\r')
    expect(after.params('sessions.write')).toEqual([{ sessionId: FIRST, data: 'ls\r' }])
  })

  it('shows what another of its tabs last had, without asking for it', async () => {
    const before = server('$ make\n')
    connected(HERE)
    connected(BOX, { rpc: before.rpc })
    show(FIRST)
    await settled()
    show(SECOND)
    await settled()
    act(() => outOfReach(BOX))
    const asked = before.methods().length
    show(FIRST)
    await settled()
    expect(screens.map(({ disposed }) => disposed)).toEqual([false, false])
    expect([drawn(), screens[0]?.shown, note()]).toEqual([1, '$ make\n', ['Connection lost']])
    expect(before.methods().slice(asked).filter((method) => method === 'sessions.attach')).toEqual([])
  })

  it('says nothing of a connection that went while it was being asked for', async () => {
    connected(HERE)
    connected(BOX, { rpc: fakeCore({ 'sessions.attach': () => new Error('connection closed') }).rpc })
    show(FIRST)
    act(() => outOfReach(BOX))
    await settled()
    expect(last()?.shown).toBe('')
  })

  it('is let go of as before with no other computer connected', async () => {
    connected(BOX, { rpc: server('$ make\n').rpc })
    show(FIRST)
    await settled()
    act(() => outOfReach(BOX))
    expect([drawn(), note()]).toEqual([0, []])
  })
})
