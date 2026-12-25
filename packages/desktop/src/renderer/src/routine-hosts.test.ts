import './test-dom'
import { createElement } from 'react'
import { AgentProfile, Routine, Squad } from '@antumi/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { RoutineEditor } from './components/RoutineEditor'
import { HostScope } from './host-scope'
import { coreOf, hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { moveRoutine, routineDraft, type RoutineDraft } from './routine-draft'
import { renderToStaticMarkup } from './test-host'
import { tellHosts, told } from './test-hosts-told'
import { BOX, byId, connected, fakeCore, HERE, uuid } from './test-two-hosts'
import { useWindow } from './window-store'

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})

const FEATURES = ['routines', 'routine-profiles', 'routine-handoff', 'agent-profiles', 'squads', 'chat-options']
const environment = (...tools: ('claude' | 'codex')[]) => ({ checkedAt: 1, searchPath: [], checks: tools.map((tool) => ({ tool, status: 'ok' as const, version: '1', path: `/bin/${tool}`, signedIn: true })) })
const profile = (n: number, name: string) => AgentProfile.parse({ id: uuid(n), name, description: '', instructions: '', agent: 'claude', capability: 'develop', archivedAt: null, createdAt: 1, updatedAt: 1 })
const squad = (n: number, name: string) => Squad.parse({ id: uuid(n), name, description: '', leaderId: uuid(90), members: [{ id: uuid(90), name: 'Lead', agent: 'claude', capability: 'readOnly' }, { id: uuid(91), name: 'Dev', agent: 'claude', capability: 'develop' }], archivedAt: null, createdAt: 1, updatedAt: 1 })
const saved = Routine.parse({
  id: uuid(1), title: 'Nightly', enabled: true, schedule: { kind: 'daily', time: '08:30' }, target: { kind: 'new', agent: 'claude', projectPaths: [], text: 'Go' },
  nextRunAt: null, lastFiredAt: null, unread: 0, lastRun: null, createdAt: 1, updatedAt: 1
})

beforeEach(() => {
  setLocale('en')
  useWindow.setState(useWindow.getInitialState(), true)
  connected(HERE, { rpc: fakeCore({}, FEATURES).rpc, environment: environment('claude', 'codex') })
  connected(BOX, { rpc: fakeCore({}, FEATURES).rpc, environment: environment('claude') })
  tellHosts(told(HERE), told(BOX))
})
afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

const editor = (props: Partial<Parameters<typeof RoutineEditor>[0]>) =>
  renderToStaticMarkup(createElement(HostScope, { host: BOX }, createElement(RoutineEditor, { routine: null, onMove: () => {}, onClose: () => {}, ...props })))
const CHOOSER = 'aria-label="Runtime location: box · Connected"'

it('asks a new routine which computer it runs on, a copy and one from a template too', () => {
  expect(editor({})).toContain(CHOOSER)
  expect(editor({ seed: { title: saved.title, schedule: saved.schedule, target: saved.target } })).toContain(CHOOSER)
})

it('names the computer of one being edited, and offers no other', () => {
  const page = editor({ routine: saved })
  expect(page).not.toContain('Runtime location')
  expect(page).toMatch(/<h2[^>]*>Edit routine<\/h2><span class="configuration-mark">.*?box/)
})

it('names the computer where no other takes routines, and says nothing with one connected', () => {
  coreOf(HERE).setState({ rpc: fakeCore({}, []).rpc })
  expect(editor({})).not.toContain('Runtime location')
  expect(editor({})).toContain('configuration-mark')
  tellHosts(told(BOX))
  expect(editor({})).not.toMatch(/Runtime location|configuration-mark/)
})

const move = (patch: Partial<RoutineDraft>) => moveRoutine(HERE, BOX, { ...routineDraft(HERE, null, null, 'claude'), title: 'Nightly', text: 'Go', kind: 'weekly', days: [], time: '22:00', ...patch }, 'as shown', (missing) => missing.join())

it('keeps what was written and when, and looks up who runs it', async () => {
  const kept = await move({ model: 'opus', effort: 'high' })
  expect(kept).toMatchObject({ draft: { title: 'Nightly', text: 'Go', kind: 'weekly', days: [], time: '22:00', agent: 'claude', model: 'opus', effort: 'high' }, projects: null, runner: { changed: false }, handoff: null, mode: null })
  // Not installed there, and its model with it.
  expect(await move({ agent: 'codex', model: 'gpt' })).toMatchObject({ draft: { agent: 'claude', model: null }, runner: { was: 'as shown', changed: true } })
  expect(await move({ agent: 'auto' })).toMatchObject({ draft: { agent: 'auto' }, runner: { changed: false } })
  expect((await move({ projectPaths: ['/code/app'] }))?.projects).toBe('/code/app')
})

it('finds the saved agent and who takes the result by name, else says what they were', async () => {
  coreOf(HERE).setState({ agentProfiles: byId(profile(3, 'Reviewer'), profile(4, 'Writer')), squads: byId(squad(5, 'Core team')) })
  coreOf(BOX).setState({ agentProfiles: byId(profile(13, 'Reviewer')), chatSettings: { promptSuggestions: true, unattendedMode: 'bypass' } })
  expect(await move({ profileId: uuid(3), handoffOn: true, handoffTarget: `profile:${uuid(3)}` })).toMatchObject({
    draft: { profileId: uuid(13), handoffOn: true, handoffTarget: `profile:${uuid(13)}` }, runner: { changed: false }, handoff: null, mode: 'acceptEdits'
  })
  expect(await move({ profileId: uuid(4), handoffOn: true, handoffTarget: `squad:${uuid(5)}` })).toMatchObject({
    draft: { profileId: null, agent: 'claude', handoffOn: true, handoffTarget: null }, runner: { changed: true }, handoff: 'Core team'
  })
})

it('says what the change of computer lost', async () => {
  const moved = await move({ agent: 'codex', projectPaths: ['/code/app'] })
  expect(moved && editor({ moved }).match(/class="host-changed"/g)).toHaveLength(2)
})

it('says the configuration a run falls back on when its provider is not there', async () => {
  const moved = await move({ agent: 'claude', modelProvider: 'only-here' })
  expect(moved && editor({ moved })).toContain('Changed to Claude Code · box’s configuration')
})
