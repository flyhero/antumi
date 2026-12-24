import { AgentProfile, ModelProvider, Squad } from '@antumi/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { composerDraft, EMPTY_DRAFT, saveComposerDraft, type ComposerDraft } from './composer-drafts'
import { counterpart, executorThere, membersThere, moveDraft, moveProjects, moveText, projectsThere, routeThere, swapDrafts, taskProfile } from './host-change'
import { useHostPreferences } from './host-preferences'
import { coreOf, hostKeys, removeHost } from './hosts'
import { BOX, byId, chat, connected, fakeCore, HERE, uuid } from './test-two-hosts'

const profile = (n: number, name: string, patch: Partial<AgentProfile> = {}) => AgentProfile.parse({ id: uuid(n), name, description: '', instructions: '', agent: 'claude', capability: 'develop', archivedAt: null, createdAt: 1, updatedAt: 1, ...patch })
const provider = (n: number, name: string): ModelProvider => ModelProvider.parse({
  id: uuid(n), name, preset: 'custom', anthropic: { baseUrl: 'https://api.example.com', auth: 'auth_token', env: {} }, openai: null, models: [{ id: 'm', label: 'M', contextWindow: null, maxOutput: null, efforts: [] }],
  defaultModel: 'm', smallModel: 'm', agents: ['claude', 'codex'], hasKey: true, revision: 1, createdAt: 1, updatedAt: 1
})
const environment = (...tools: ('claude' | 'codex')[]) => ({ checkedAt: 1, searchPath: [], checks: tools.map((tool) => ({ tool, status: 'ok' as const, version: '1', path: `/bin/${tool}`, signedIn: true })) })

beforeEach(() => {
  vi.stubGlobal('window', { antumi: undefined, addEventListener() {}, removeEventListener() {} })
  connected(HERE, { environment: environment('claude', 'codex') })
  connected(BOX, { environment: environment('claude') })
})
afterEach(() => {
  for (const host of hostKeys()) removeHost(host)
  vi.unstubAllGlobals()
})

const at = (path: string, key: string | null = null) => ({ path, key })
it.each([
  ['the same folder', ['/code/app'], [at('/code/app')], [at('/code/app')], ['/code/app'], []],
  ['another folder of the same repository', ['/code/app'], [at('/code/app', 'k')], [at('/srv/app', 'k')], ['/srv/app'], []],
  ['the same folder over the same repository elsewhere', ['/code/app'], [at('/code/app', 'k')], [at('/srv/app', 'k'), at('/code/app')], ['/code/app'], []],
  ['none, where it is not there', ['/code/app'], [at('/code/app', 'k')], [at('/srv/app', 'other')], [], ['/code/app']],
  ['none, where only the second is there', ['/code/app', '/code/lib'], [], [at('/code/lib')], [], ['/code/app', '/code/lib']],
  ['the first alone, where the second is not', ['/code/app', '/code/lib'], [], [at('/code/app')], ['/code/app'], ['/code/lib']],
  ['none for none', [], [], [at('/code/app')], [], []]
])('keeps %s', (_, paths, here, there, kept, missing) => {
  expect(projectsThere(paths, here, there)).toMatchObject({ paths: kept, missing })
})

it('knows the projects a host lists and those its work is in, by the key it sends', async () => {
  const listing = (path: string) => fakeCore({
    'projects.recent': () => [path], 'projects.describe': () => [{ path, worktree: false, source: null, branch: null, projectKey: 'github.com/a/app' }]
  }, ['project-choices']).rpc
  connected(HERE, { rpc: listing('/code/app') })
  connected(BOX, { rpc: listing('/srv/app'), conversations: byId(chat(3, 'Box', { projectPaths: ['/code/lib'] })) })
  expect((await moveProjects(HERE, BOX, ['/code/lib'])).paths).toEqual(['/code/lib'])
})

it('finds the same by id before by name', () => {
  const there = [{ id: '2', name: 'Reviewer' }, { id: '1', name: 'Renamed' }]
  expect(counterpart({ id: '1', name: 'Reviewer' }, there)?.id).toBe('1')
  expect(counterpart({ id: '9', name: 'Reviewer' }, there)?.id).toBe('2')
  expect(counterpart({ id: '9', name: 'Writer' }, there)).toBeNull()
})

const route = (wanted: Partial<Parameters<typeof routeThere>[2]>) => routeThere(HERE, BOX, { agent: 'claude', profile: null, provider: null, ...wanted }, taskProfile, null)
it('keeps the agent and provider of the same name, else what the host starts with', () => {
  coreOf(HERE).setState({ modelProviders: [provider(1, 'Plan'), provider(2, 'Other')] })
  coreOf(BOX).setState({ modelProviders: [provider(7, 'Plan')] })
  useHostPreferences.of(BOX).setState({ defaultProviders: { claude: uuid(7) } })
  expect(route({})).toMatchObject({ agent: 'claude', provider: null, changed: false })
  expect(route({ provider: uuid(1) })).toMatchObject({ provider: uuid(7), changed: false })
  expect(route({ provider: uuid(2) })).toMatchObject({ provider: uuid(7), changed: true })
  // Not installed there.
  expect(route({ agent: 'codex' })).toMatchObject({ agent: 'claude', provider: uuid(7), changed: true })
})

it('keeps a saved agent of the same name with its own provider, else its external agent alone', () => {
  coreOf(BOX).setState({ agentProfiles: byId(profile(7, 'Reviewer', { modelProvider: uuid(8) }), profile(9, 'Old', { archivedAt: 1 })) })
  expect(route({ profile: profile(1, 'Reviewer') })).toMatchObject({ profile: { id: uuid(7) }, provider: uuid(8), changed: false })
  expect(route({ profile: profile(1, 'Old') })).toMatchObject({ profile: null, agent: 'claude', changed: true })
})

it('gives a task to the team or saved agent of the same name, else says who it was for', () => {
  const squad = (n: number, name: string) => Squad.parse({ id: uuid(n), name, description: '', leaderId: uuid(90), members: [{ id: uuid(90), name: 'Lead', agent: 'claude', capability: 'readOnly' }, { id: uuid(91), name: 'Dev', agent: 'claude', capability: 'develop' }], archivedAt: null, createdAt: 1, updatedAt: 1 })
  coreOf(HERE).setState({ squads: byId(squad(1, 'Core team'), squad(2, 'Docs team')), agentProfiles: byId(profile(3, 'Writer')) })
  coreOf(BOX).setState({ squads: byId(squad(11, 'Core team')) })
  const give = (executor: Partial<Parameters<typeof executorThere>[2]>) => executorThere(HERE, BOX, { agent: 'claude', squadId: null, profileId: null, ...executor }, null)
  expect(give({ squadId: uuid(1) })).toMatchObject({ squadId: uuid(11), was: null })
  expect(give({ squadId: uuid(2) })).toMatchObject({ squadId: null, agent: 'claude', was: 'Docs team' })
  expect(give({ profileId: uuid(3) })).toMatchObject({ profileId: null, agent: 'claude', was: 'Writer' })
  expect(give({ agent: null })).toMatchObject({ agent: null, was: null })
  expect(give({ agent: 'codex' })).toMatchObject({ agent: null, was: 'Codex' })
})

it('asks the other host whether it has a member\'s model', async () => {
  const catalog = { models: [{ id: 'opus', label: 'Opus', description: '', efforts: [], isDefault: true }] }
  coreOf(BOX).setState({ rpc: fakeCore({ 'conversations.chatCatalog': () => catalog }).rpc })
  const member = (key: string, model?: string) => ({ key, agent: 'claude' as const, name: null, role: '', ...(model ? { model } : {}) })
  const { members, changed } = await membersThere(HERE, BOX, [member('a', 'opus'), member('b', 'local-only'), member('c')])
  expect(members.map((each) => each.model)).toEqual(['opus', undefined, undefined])
  expect(Object.keys(changed)).toEqual(['b'])
})

it('keeps the words, with what they mention found there', async () => {
  coreOf(BOX).setState({ agentProfiles: byId(profile(7, 'Reviewer')) })
  const mentions = [
    { start: 0, end: 6, target: { kind: 'file' as const, path: '/code/app/src/a.ts', relative: 'src/a.ts' } },
    { start: 7, end: 15, target: { kind: 'agent' as const, id: uuid(1), name: 'Reviewer' } },
    { start: 16, end: 20, target: { kind: 'conversation' as const, id: uuid(5), title: 'Here' } },
    { start: 21, end: 25, target: { kind: 'file' as const, path: '/Users/me/note.txt', relative: null } }
  ]
  const { value, left } = await moveText(HERE, BOX, { text: 'src/a. Reviewer Here note', mentions }, new Map([['/code/app', '/srv/app']]))
  expect(value.text).toBe('src/a. Reviewer Here note')
  expect(value.mentions.map(({ target }) => target)).toEqual([
    { kind: 'file', path: '/srv/app/src/a.ts', relative: 'src/a.ts' }, { kind: 'agent', id: uuid(7), name: 'Reviewer' }
  ])
  expect(left).toEqual(['Here', 'note.txt'])
})

it('changes places with an unfinished message already there', async () => {
  const slot = `new:${BOX}`
  const draft = (text: string) => ({ text, mentions: [], images: [] })
  saveComposerDraft(null, draft('typed here'))
  saveComposerDraft(slot, draft('typed there'))
  expect((await swapDrafts({ host: HERE, slot: null }, { host: BOX, slot }, draft('typed here')))?.text).toBe('typed here')
  expect(composerDraft(slot).text).toBe('typed here')
  expect(composerDraft(null).text).toBe('typed there')
  saveComposerDraft(slot, EMPTY_DRAFT)
  await swapDrafts({ host: HERE, slot: null }, { host: BOX, slot }, draft('typed there'))
  expect(composerDraft(null)).toEqual(EMPTY_DRAFT)
  saveComposerDraft(slot, EMPTY_DRAFT)
})


const imageId = (letter: string) => `${letter.repeat(64)}.png`
const [A, B] = [imageId('a'), imageId('b')]

// A core that keeps images by what is in them, as the real one does; `drops` of its uploads fail first.
function keepsImages(drops = 0) {
  const kept = new Map<string, string>()
  const uploads = new Map<string, string>()
  const field = (params: unknown, name: string): string => String(typeof params === 'object' && params ? Reflect.get(params, name) : '')
  const core = fakeCore({
    'attachments.begin': () => {
      if (drops-- > 0) return new Error('connection closed')
      const uploadId = `up-${uploads.size}`
      uploads.set(uploadId, '')
      return { uploadId }
    },
    'attachments.append': (params) => { uploads.set(field(params, 'uploadId'), field(params, 'data')); return { ok: true } },
    'attachments.commit': (params) => {
      const data = uploads.get(field(params, 'uploadId')) ?? ''
      const id = `${Buffer.from(data, 'base64').toString()}.png`
      kept.set(id, data)
      return { id, size: 4, mime: 'image/png', width: 8, height: 6 }
    },
    'attachments.stat': (params) => kept.has(field(params, 'id')) ? { id: field(params, 'id'), size: 4, mime: 'image/png', width: 8, height: 6 } : new Error('no such image'),
    'attachments.read': (params) => ({ data: kept.get(field(params, 'id')) ?? '' })
  })
  return { ...core, kept, holds: (id: string) => { kept.set(id, Buffer.from(id.replace('.png', '')).toString('base64')); return { id, width: 8, height: 6 } } }
}

describe('two unfinished messages with an image each', () => {
  const slot = `new:${BOX}`
  const swap = (moved: ComposerDraft) => swapDrafts({ host: HERE, slot: null }, { host: BOX, slot }, moved)
  const start = (here = keepsImages(), box = keepsImages()) => {
    coreOf(HERE).setState({ rpc: here.rpc })
    coreOf(BOX).setState({ rpc: box.rpc })
    const mine = { text: 'typed here', mentions: [], images: [here.holds(A)] }
    saveComposerDraft(null, mine)
    saveComposerDraft(slot, { text: 'typed there', mentions: [], images: [box.holds(B)] })
    return { here, box, mine }
  }
  afterEach(() => { for (const each of [null, slot]) saveComposerDraft(each, EMPTY_DRAFT) })

  it('change places, each with its own', async () => {
    const { here, box, mine } = start()
    const moved = await moveDraft(HERE, BOX, mine, new Map())
    expect(moved && await swap(moved.draft)).toMatchObject({ text: 'typed here' })
    expect(composerDraft(slot)).toMatchObject({ text: 'typed here', images: [{ id: A }] })
    expect(composerDraft(null)).toMatchObject({ text: 'typed there', images: [{ id: B }] })
    // Each is where its message is, to be shown and sent from there.
    expect([...box.kept.keys()]).toContain(A)
    expect([...here.kept.keys()]).toContain(B)
  })

  it('leave the one there with its image where nothing was written here', async () => {
    const { here } = start()
    saveComposerDraft(null, EMPTY_DRAFT)
    expect(await swap(EMPTY_DRAFT)).toMatchObject({ text: 'typed there', images: [{ id: B }] })
    expect(composerDraft(slot)).toMatchObject({ text: 'typed there', images: [{ id: B }] })
    expect(composerDraft(null)).toEqual(EMPTY_DRAFT)
    expect(here.kept.has(B)).toBe(false)
  })

  it('stay as they were where the page was left meanwhile', async () => {
    const { mine } = start()
    expect(await swapDrafts({ host: HERE, slot: null }, { host: BOX, slot }, mine, () => false)).toBeNull()
    expect(composerDraft(null).text).toBe('typed here')
    expect(composerDraft(slot).text).toBe('typed there')
  })

  it('get there though a first try fails', async () => {
    const { mine } = start(undefined, keepsImages(1))
    expect((await moveDraft(HERE, BOX, mine, new Map()))?.draft.images).toEqual([{ id: A, width: 8, height: 6 }])
  })

  it('wait for a host that is up but not connected here yet', async () => {
    const { mine, box } = start()
    coreOf(BOX).setState({ rpc: null, connection: 'connecting' })
    const moving = moveDraft(HERE, BOX, mine, new Map())
    await new Promise((resolve) => setTimeout(resolve, 5))
    coreOf(BOX).setState({ rpc: box.rpc, connection: 'connected' })
    expect((await moving)?.draft.images).toHaveLength(1)
  })
})
