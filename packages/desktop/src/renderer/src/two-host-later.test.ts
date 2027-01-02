import { container, elements, handler, testDocument, type FakeElement } from './test-dom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Routine, ScheduledRun } from '@antumi/protocol'
import { RoutinesView } from './components/RoutinesView'
import { useHostKey } from './host-scope'
import { coreOf, removeHost } from './hosts'
import { setLocale } from './i18n'
import { setPreference, usePreferences } from './preferences'
import { listsOf, mergedRoutines, mergedSchedules } from './later-list'
import { BOX, connected, fakeCore, HERE, outOfReach, uuid } from './test-two-hosts'
import { setRoutinesOpen, useWindow } from './window-store'

// The editor has more of a page than there is here; what matters is whose it is.
const edited = vi.hoisted((): { host: string; routine: string | null }[] => [])
vi.mock('./components/RoutineEditor', () => ({
  RoutineEditor: ({ routine }: { routine: Routine | null }) => { edited.push({ host: useHostKey(), routine: routine?.title ?? null }); return null }
}))

const FEATURES = ['routines', 'schedules', 'conversation-archive', 'attention-summaries']
const routine = (n: number, title: string, patch: Partial<Routine> = {}): Routine => ({
  id: uuid(n), title, enabled: true, schedule: { kind: 'daily', time: '13:00' }, target: { kind: 'new', agent: 'claude', projectPaths: [], text: 'Go' },
  nextRunAt: null, lastFiredAt: null, unread: 0, lastRun: null, createdAt: n, updatedAt: n, ...patch
})
const run = (n: number, title: string, patch: Partial<ScheduledRun> = {}): ScheduledRun => ({
  id: uuid(n), title, agent: 'claude', target: { kind: 'conversation', conversationId: uuid(90), text: 'Go' }, notBefore: null, resetsAt: null, status: 'waiting',
  conversationId: null, attempts: 0, error: null, createdAt: n, settledAt: null, ...patch
})

let root: Root
let page: FakeElement
let here: ReturnType<typeof fakeCore>
let box: ReturnType<typeof fakeCore>
const withClass = (name: string) => elements(page, (each) => (each.getAttribute('class') ?? '').split(' ').includes(name))
// What a title's button is called, and what it shows of that.
const names = () => withClass('schedule-title').map((each) => each.textContent)
const titles = () => names().map((name) => name.split(' · ')[0])
const rowMarks = () => withClass('schedule-meta').map((each) => elements(each, (its) => its.getAttribute('class') === 'host-mark').map((its) => its.textContent).join())
const button = (label: string, at = 0) => {
  const found = elements(page, (each) => each.nodeName === 'BUTTON' && (each.getAttribute('aria-label') === label || each.textContent === label))[at]
  if (!found) throw new Error(`no button ${label}`)
  return found
}
const press = (label: string, at = 0) => act(() => handler(button(label, at), 'onClick')({}))
const settled = () => act(async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve() })
const draw = () => act(() => root.render(createElement(RoutinesView)))

beforeEach(() => {
  setLocale('en')
  here = fakeCore({}, FEATURES)
  box = fakeCore({}, FEATURES)
  connected(HERE, { rpc: here.rpc, routines: [routine(1, 'Here first'), routine(5, 'Here last')], schedules: [run(11, 'Here run'), run(12, 'Here done', { status: 'started', settledAt: 40 })] })
  connected(BOX, { rpc: box.rpc, routines: [routine(3, 'Box middle')], schedules: [run(21, 'Box run'), run(22, 'Box next'), run(23, 'Box done', { status: 'started', settledAt: 50 })] })
  useWindow.setState(useWindow.getInitialState(), true)
  usePreferences.setState(usePreferences.getInitialState(), true)
  edited.length = 0
  const made = container()
  page = made.node
  root = createRoot(made.element)
})
afterEach(() => {
  act(() => root.unmount())
  removeHost(HERE)
  removeHost(BOX)
})

describe('the routines of two computers', () => {
  it('are one list, the other computer\'s saying so, each acting on its own', async () => {
    draw()
    expect(titles()).toEqual(['Here first', 'Box middle', 'Here last'])
    expect(rowMarks()).toEqual(['', 'box', ''])
    expect(names()).toEqual(['Here first', 'Box middle · box', 'Here last'])
    press('Run once now: Box middle')
    await settled()
    expect(box.params('routines.runNow')).toEqual([{ id: uuid(3) }])
    expect(here.methods()).toEqual([])
    const more = button('More actions', 1)
    act(() => handler(more, 'onClick')({ currentTarget: more }))
    const edit = elements(testDocument.body, (each) => each.getAttribute('role') === 'menuitem' && each.textContent === 'Edit')[0]
    if (!edit) throw new Error('no Edit menu item')
    act(() => handler(edit, 'onClick')({}))
    expect(edited.at(-1)).toEqual({ host: BOX, routine: 'Box middle' })
  })

  it('are kept to one computer, or listed by computer, whose heading says it for its rows', () => {
    draw()
    press('Group by computer')
    expect(withClass('later-host-heading').map((each) => each.textContent)).toEqual(['This computer2', 'box1'])
    expect(rowMarks()).toEqual(['', '', ''])
    act(() => { setPreference('laterHiddenHosts', [HERE]); setPreference('laterByHost', false) })
    expect(titles()).toEqual(['Box middle'])
  })

  it('makes a new one on the computer the page was opened from, else on the one the list is kept to', () => {
    act(() => setRoutinesOpen(true, 'routines', BOX))
    draw()
    press('New routine')
    expect(edited.at(-1)).toEqual({ host: BOX, routine: null })
    act(() => setPreference('laterHiddenHosts', [BOX]))
    press('New routine')
    expect(edited.at(-1)).toEqual({ host: HERE, routine: null })
  })

  it('can be read but not acted on while their computer is out of reach, and none is made there', () => {
    act(() => setRoutinesOpen(true, 'routines', BOX))
    draw()
    act(() => outOfReach(BOX))
    expect(withClass('routine-row').map((each) => each.getAttribute('data-interrupted'))).toEqual([null, 'true', null])
    expect(button('Run once now: Box middle').attributes.has('disabled')).toBe(true)
    expect(button('Run once now: Here first').attributes.has('disabled')).toBe(false)
    press('New routine')
    expect(edited.at(-1)?.host).toBe(HERE)
    // What unattended runs may do is said once, for the one that answers.
    expect(withClass('later-permission')).toEqual([])
  })

  it('has no more to choose from with one computer', () => {
    act(() => removeHost(BOX))
    draw()
    expect(titles()).toEqual(['Here first', 'Here last'])
    expect(withClass('later-tools')).toEqual([])
    expect(withClass('host-mark')).toEqual([])
  })
})

describe('the reservations of two computers', () => {
  beforeEach(() => act(() => setRoutinesOpen(true, 'schedules')))

  it('keep each computer\'s queue whole, and move within it', async () => {
    draw()
    expect(titles()).toEqual(['Here run', 'Box run', 'Box next', 'Box done', 'Here done'])
    expect(rowMarks()).toEqual(['', 'box', 'box', 'box', ''])
    expect(withClass('schedule-index').map((each) => each.textContent)).toEqual(['1', '1', '2', '', ''])
    press('Move earlier', 2)
    await settled()
    expect(box.params('schedules.reorder')).toEqual([{ ids: [uuid(22), uuid(21)] }])
    expect(here.methods()).toEqual([])
  })

  it('clear what is over on each computer that answers', async () => {
    draw()
    press('Clear history')
    await settled()
    expect([here.methods(), box.methods()]).toEqual([['schedules.clear'], ['schedules.clear']])
    act(() => outOfReach(BOX))
    press('Clear history')
    await settled()
    expect(here.methods()).toHaveLength(2)
  })
})

it('leaves one computer\'s lists in the order it gave them', () => {
  const only = <T>(value: T[]) => [{ host: HERE, value }]
  expect(mergedRoutines(only([routine(9, 'b'), routine(2, 'a')])).map(({ item }) => item.title)).toEqual(['b', 'a'])
  const { settled: over } = mergedSchedules(only([run(1, 'x', { status: 'started', settledAt: 1 }), run(2, 'y', { status: 'started', settledAt: 9 })]))
  expect(over.map(({ item }) => item.title)).toEqual(['x', 'y'])
  expect(listsOf(over, false)).toHaveLength(1)
  expect(coreOf(HERE).getState().routines).toHaveLength(2)
})
