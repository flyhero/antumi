import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SourceInbox } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'

const OLD = 'antumi.preferences'
const ONE = '11111111-1111-4111-8111-111111111111'
const TWO = '22222222-2222-4222-8222-222222222222'
const BOX = 'ssh:dev@box'
const PROJECT = '/work/app'

const storage = new Map<string, string>()
let full = false
let events: EventTarget

beforeEach(() => {
  vi.resetModules()
  storage.clear()
  full = false
  events = new EventTarget()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full) throw new Error('quota exceeded')
      storage.set(key, value)
    },
    removeItem: (key: string) => { storage.delete(key) },
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() { return storage.size }
  })
  vi.stubGlobal('window', { addEventListener: events.addEventListener.bind(events), matchMedia: () => ({ matches: false, addEventListener() {} }) })
})

afterEach(() => vi.unstubAllGlobals())

// A window as it starts: modules of its own over the storage every window shares.
async function openWindow() {
  vi.resetModules()
  const hosts = await import('./hosts')
  const preferences = await import('./host-preferences')
  return { ...hosts, ...preferences, of: preferences.useHostPreferences.of }
}

type Window = Awaited<ReturnType<typeof openWindow>>

// As connecting does: the key is certain, then the host tells its id.
function connect(window: Window, host: HostKey, id?: string) {
  window.registerHost(host)
  window.placeHost(host)
  window.learnHostId(host, id)
}

const saved = (owner: string): unknown => JSON.parse(storage.get(`antumi.host:${owner}:preferences`) ?? 'null')

function changedElsewhere(key: string) {
  events.dispatchEvent(Object.assign(new Event('storage'), { key }))
}

describe('values from when there was one host', () => {
  const old = JSON.stringify({
    theme: 'dark', projectNames: { [PROJECT]: 'Shop' }, projectColors: { [PROJECT]: 'purple' }, pinnedAgentIds: [ONE], disabledAgents: ['codex'],
    defaultProviders: { claude: 'gateway-123', codex: null }, translateModels: { codex: 'small' }, danmaku: { agent: 'claude', providerId: null, model: 'haiku' },
    ignoredAgentUpdates: { local: { codex: '0.173.0' }, [BOX]: { pi: '1.7.0' } }
  })
  const inboxSeen = JSON.stringify({ 'jira/default': ['A-1'] })
  const inboxProjects = JSON.stringify({ 'jira/default': [PROJECT] })
  const told = JSON.stringify({ since: 5, keys: ['k'] })

  beforeEach(() => {
    storage.set(OLD, old)
    storage.set('antumi.inbox-seen', inboxSeen)
    storage.set('antumi.inbox-investigation-projects', inboxProjects)
    storage.set('antumi.quotaAdviceSent', '["advice"]')
    storage.set('antumi.reworkNoticesTold', told)
  })

  it('go to the first host in use, and stay where they were', async () => {
    const window = await openWindow()
    connect(window, 'local', ONE)
    expect(window.of('local').getState()).toMatchObject({
      projectNames: { [PROJECT]: 'Shop' }, projectColors: { [PROJECT]: 'purple' }, pinnedAgentIds: [ONE], disabledAgents: ['codex'],
      defaultProviders: { claude: 'gateway-123', codex: null }, quickModels: { codex: 'small' }, danmakuModel: { agent: 'claude', model: 'haiku' },
      ignoredAgentUpdates: { codex: '0.173.0' }, inboxSeen: { 'jira/default': ['A-1'] }, inboxProjects: { 'jira/default': [PROJECT] },
      quotaAdviceSent: ['advice'], reworkTold: { since: 5, keys: ['k'] }
    })
    window.setHostPreference('local', 'projectNames', { [PROJECT]: 'Store' })
    expect(JSON.parse(storage.get(OLD) ?? '{}')).toMatchObject(JSON.parse(old))
    expect(storage.get('antumi.inbox-seen')).toBe(inboxSeen)
    expect(storage.get('antumi.inbox-investigation-projects')).toBe(inboxProjects)
    expect(storage.get('antumi.reworkNoticesTold')).toBe(told)
  })

  it('show from the first frame, before the host is certain', async () => {
    const window = await openWindow()
    window.registerHost('local')
    expect(window.of('local').getState().projectNames).toEqual({ [PROJECT]: 'Shop' })
  })

  it('leave a host connected later with defaults, but for the releases ignored there', async () => {
    const window = await openWindow()
    connect(window, 'local', ONE)
    connect(window, BOX, TWO)
    expect(window.of(BOX).getState()).toEqual({ ...window.DEFAULT_HOST_PREFERENCES, ignoredAgentUpdates: { pi: '1.7.0' } })
  })

  it('stay with the first host once the app starts on another', async () => {
    connect(await openWindow(), 'local', ONE)
    const window = await openWindow()
    connect(window, BOX, TWO)
    expect(window.of(BOX).getState().projectNames).toEqual({})
    connect(window, 'local', ONE)
    expect(window.of('local').getState().projectNames).toEqual({ [PROJECT]: 'Shop' })
  })

  it('are not taken again over what was cleared since', async () => {
    const window = await openWindow()
    connect(window, 'local', ONE)
    window.setHostPreference('local', 'projectNames', {})
    const later = await openWindow()
    connect(later, 'local', ONE)
    expect(later.of('local').getState().projectNames).toEqual({})
  })

  it('still show where storage is full', async () => {
    full = true
    const window = await openWindow()
    connect(window, 'local', ONE)
    expect(window.of('local').getState().projectNames).toEqual({ [PROJECT]: 'Shop' })
    window.setHostPreference('local', 'projectNames', { [PROJECT]: 'Store' })
    expect(window.of('local').getState().projectNames).toEqual({ [PROJECT]: 'Store' })
  })
})

// Each host had its own for a while.
describe('the mode plans are carried out in', () => {
  const record = (mode: string) => JSON.stringify({ planRunMode: mode, projectNames: { [PROJECT]: 'Shop' } })
  const shown = async () => {
    vi.resetModules()
    return (await import('./preferences')).usePreferences.getState().planRunMode
  }

  it('is taken from the host that had what was saved before there were several', async () => {
    storage.set('antumi.host-heir', TWO)
    storage.set(OLD, JSON.stringify({ planRunMode: 'auto', theme: 'dark' }))
    storage.set(`antumi.host:${ONE}:preferences`, record('bypass'))
    storage.set(`antumi.host:${TWO}:preferences`, record('ask'))
    expect(await shown()).toBe('ask')
    expect(JSON.parse(storage.get(OLD) ?? '')).toMatchObject({ planRunMode: 'ask', theme: 'dark' })
    expect([saved(ONE), saved(TWO)]).toEqual([{ projectNames: { [PROJECT]: 'Shop' } }, { projectNames: { [PROJECT]: 'Shop' } }])
  })

  it('is taken from the first host that has one where that one has none', async () => {
    storage.set('antumi.host-heir', TWO)
    storage.set(`antumi.host:${TWO}:preferences`, '{}')
    storage.set(`antumi.host:${BOX}:preferences`, record('no such mode'))
    storage.set(`antumi.host:${ONE}:preferences`, record('acceptEdits'))
    expect(await shown()).toBe('acceptEdits')
  })

  it('is taken once, and is the one picked since after that', async () => {
    storage.set(`antumi.host:${ONE}:preferences`, record('ask'))
    expect(await shown()).toBe('ask')
    const { setPreference } = await import('./preferences')
    setPreference('planRunMode', 'bypass')
    expect(await shown()).toBe('bypass')
  })

  it('stays as it was for one who never had several, and is used where storage is full', async () => {
    storage.set(OLD, JSON.stringify({ planRunMode: 'acceptEdits' }))
    expect(await shown()).toBe('acceptEdits')
    storage.set(`antumi.host:${ONE}:preferences`, record('ask'))
    full = true
    expect(await shown()).toBe('ask')
  })
})

describe('two hosts', () => {
  it('keep the names, colours and order of the same project apart', async () => {
    const window = await openWindow()
    connect(window, 'local', ONE)
    connect(window, BOX, TWO)
    const { renameProject } = await import('./project-names')
    const { setProjectColor } = await import('./project-colors')
    renameProject('local', PROJECT, 'Here')
    renameProject(BOX, PROJECT, 'There')
    setProjectColor('local', PROJECT, 'purple')
    setProjectColor(BOX, PROJECT, 'teal')
    window.setHostPreference('local', 'conversationSidebarOrder', { projects: ['/b', PROJECT], rows: {}, children: {} })
    window.setHostPreference(BOX, 'conversationSidebarOrder', { projects: [PROJECT, '/b'], rows: {}, children: {} })

    const later = await openWindow()
    connect(later, BOX, TWO)
    connect(later, 'local', ONE)
    const names = await import('./project-names')
    expect([names.projectName('local', PROJECT), names.projectName(BOX, PROJECT)]).toEqual(['Here', 'There'])
    expect(later.of('local').getState()).toMatchObject({ projectColors: { [PROJECT]: 'purple' }, conversationSidebarOrder: { projects: ['/b', PROJECT] } })
    expect(later.of(BOX).getState()).toMatchObject({ projectColors: { [PROJECT]: 'teal' }, conversationSidebarOrder: { projects: [PROJECT, '/b'] } })
  })

  it('keep what was seen of an inbox apart, for the same provider instance on both', async () => {
    const window = await openWindow()
    connect(window, 'local', ONE)
    connect(window, BOX, TWO)
    const { hasFreshIssues } = await import('./inbox-news')
    const inbox = SourceInbox.parse({
      provider: 'jira', instance: 'default', active: true, dismissed: [], refreshedAt: 1, refreshing: false, problem: null,
      items: [{ key: 'A-1', title: 'A', url: 'https://demo.test/A-1', status: 'Open', statusCategory: 'todo', type: 'Bug', priority: null, updatedAt: null }]
    })
    window.setHostPreference('local', 'inboxSeen', { 'jira/default': ['A-1'] })
    window.setHostPreference(BOX, 'inboxSeen', { 'jira/default': [] })
    const fresh = (host: HostKey) => hasFreshIssues({ 'jira/default': inbox }, window.of(host).getState().inboxSeen)
    expect([fresh('local'), fresh(BOX)]).toEqual([false, true])
  })

  it('keep a plugin page\'s state and a new agent\'s draft apart, the first host reading the old ones', async () => {
    const page = { plugin: 'dev.a.one', page: 'forum' }
    const oldPage = 'antumi.pluginPage:dev.a.one:forum'
    storage.set(oldPage, '{"tab":1}')
    storage.set('antumi.agent-profile-drafts', JSON.stringify({ new: { name: 'Old', agent: 'codex' } }))
    const window = await openWindow()
    connect(window, 'local', ONE)
    connect(window, BOX, TWO)
    const pages = await import('./plugin-pages')
    const drafts = await import('./agent-profile-drafts')
    expect(pages.readPluginPageState('local', page)).toEqual({ tab: 1 })
    expect(pages.readPluginPageState(BOX, page)).toBeNull()
    pages.savePluginPageState(BOX, page, { tab: 2 })
    pages.savePluginPageState(BOX, { ...page, page: 'news' }, { tab: 3 })
    expect(pages.readPluginPageState(BOX, page)).toEqual({ tab: 2 })
    expect(pages.readPluginPageState('local', page)).toEqual({ tab: 1 })
    expect(storage.get(oldPage)).toBe('{"tab":1}')
    expect(drafts.readProfileDraft('local', 'new')?.name).toBe('Old')
    expect(drafts.readProfileDraft(BOX, 'new')).toBeNull()
  })

  it('lose nothing when two windows write to each at once', async () => {
    const left = await openWindow()
    const right = await openWindow()
    for (const window of [left, right]) {
      connect(window, 'local', ONE)
      connect(window, BOX, TWO)
    }
    left.setHostPreference('local', 'projectNames', { [PROJECT]: 'Here' })
    right.setHostPreference(BOX, 'projectNames', { [PROJECT]: 'There' })
    left.setHostPreference(BOX, 'gitLastProject', '/b')
    right.setHostPreference('local', 'gitLastProject', '/a')
    expect(saved(ONE)).toMatchObject({ projectNames: { [PROJECT]: 'Here' }, gitLastProject: '/a' })
    expect(saved(TWO)).toMatchObject({ projectNames: { [PROJECT]: 'There' }, gitLastProject: '/b' })
  })

  it('follow what another window saves of the host it was for', async () => {
    const window = await openWindow()
    window.followHostPreferences()
    connect(window, 'local', ONE)
    connect(window, BOX, TWO)
    const before = window.of('local').getState()
    storage.set(`antumi.host:${TWO}:preferences`, JSON.stringify({ gitLastProject: '/b' }))
    changedElsewhere(`antumi.host:${TWO}:preferences`)
    expect(window.of(BOX).getState().gitLastProject).toBe('/b')
    expect(window.of('local').getState()).toBe(before)
  })
})

describe('the id of a host', () => {
  it('takes over what was kept under its key, once', async () => {
    const window = await openWindow()
    connect(window, 'local')
    window.setHostPreference('local', 'projectNames', { [PROJECT]: 'Here' })
    expect(saved('local')).toMatchObject({ projectNames: { [PROJECT]: 'Here' } })

    window.learnHostId('local', ONE)
    expect(saved('local')).toBeNull()
    expect(saved(ONE)).toMatchObject({ projectNames: { [PROJECT]: 'Here' } })
    window.setHostPreference('local', 'gitLastProject', '/a')
    window.learnHostId('local', ONE)
    expect(saved(ONE)).toMatchObject({ projectNames: { [PROJECT]: 'Here' }, gitLastProject: '/a' })

    // Known before connecting the next time, so nothing shows as its defaults meanwhile.
    const later = await openWindow()
    later.registerHost('local')
    expect(later.of('local').getState()).toMatchObject({ projectNames: { [PROJECT]: 'Here' }, gitLastProject: '/a' })
  })

  it('brings its values to the alias it was renamed to', async () => {
    const window = await openWindow()
    connect(window, BOX, TWO)
    window.setHostPreference(BOX, 'projectNames', { [PROJECT]: 'There' })
    window.setHostPreference(BOX, 'gitLastProject', '/b')
    const later = await openWindow()
    later.registerHost('ssh:box')
    later.placeHost('ssh:box')
    later.setHostPreference('ssh:box', 'gitLastProject', '/c')
    later.learnHostId('ssh:box', TWO)
    expect(later.of('ssh:box').getState()).toMatchObject({ projectNames: { [PROJECT]: 'There' }, gitLastProject: '/c' })
  })

  it('tells another backend under the same key apart', async () => {
    const window = await openWindow()
    connect(window, 'local', ONE)
    window.setHostPreference('local', 'projectNames', { [PROJECT]: 'Here' })
    const other = await openWindow()
    connect(other, 'local', TWO)
    expect(other.of('local').getState().projectNames).toEqual({})
    other.setHostPreference('local', 'projectNames', { [PROJECT]: 'Test' })
    window.setHostPreference('local', 'gitLastProject', '/a')
    expect(saved(ONE)).toMatchObject({ projectNames: { [PROJECT]: 'Here' }, gitLastProject: '/a' })
    expect(saved(TWO)).toMatchObject({ projectNames: { [PROJECT]: 'Test' } })
  })

  it('is ignored when it is none', async () => {
    const window = await openWindow()
    connect(window, 'local', '../preferences')
    window.setHostPreference('local', 'gitLastProject', '/a')
    expect(saved('local')).toMatchObject({ gitLastProject: '/a' })
  })
})

it('falls back field by field on what it cannot read', async () => {
  storage.set('antumi.host-heir', ONE)
  storage.set(`antumi.host:${TWO}:preferences`, JSON.stringify({ projectColors: { [PROJECT]: 'invalid' }, gitLastProject: '/b' }))
  const window = await openWindow()
  connect(window, BOX, TWO)
  expect(window.of(BOX).getState()).toMatchObject({ projectColors: {}, gitLastProject: '/b' })
})

it('keeps nothing of no host', async () => {
  const window = await openWindow()
  window.setHostPreference(null, 'gitLastProject', '/b')
  expect(window.of(null).getState()).toEqual(window.DEFAULT_HOST_PREFERENCES)
  expect([...storage.keys()].filter((key) => key.startsWith('antumi.host'))).toEqual([])
})

describe('the copies core keeps', () => {
  const settings = { promptSuggestions: true, disabledAgents: ['codex' as const], titleModels: { claude: 'haiku' } }

  it('are taken by a host never set up here, once', async () => {
    storage.set('antumi.host-heir', ONE)
    const window = await openWindow()
    connect(window, BOX, TWO)
    window.takeMirrored(BOX, settings)
    expect(window.of(BOX).getState()).toMatchObject({ disabledAgents: ['codex'], quickModels: { claude: 'haiku' } })
    window.setHostPreference(BOX, 'disabledAgents', [])
    window.takeMirrored(BOX, settings)
    expect(window.of(BOX).getState().disabledAgents).toEqual([])
  })

  it('do not come over what this computer had, even none', async () => {
    storage.set(OLD, JSON.stringify({ theme: 'dark' }))
    const window = await openWindow()
    connect(window, 'local', ONE)
    window.takeMirrored('local', settings)
    expect(window.of('local').getState()).toMatchObject({ disabledAgents: [], quickModels: {} })
  })
})
