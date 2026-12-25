import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HostKey } from '../../shared/backend-location'
import { chooseConfigurationHost, configurationHost, hostForNew, openHostSettings, rememberConfigurationHost } from './front-host'
import { answers, hostsToChoose } from './host-choice'
import { learnOwner } from './host-storage'
import { hostKeys, removeHost } from './hosts'
import { createdOn, settleNewWorkHost, useNewWorkHosts } from './new-work-host'
import { BOX, byId, chat, connected, HERE, outOfReach, uuid } from './test-two-hosts'
import { tellHosts, told } from './test-hosts-told'
import { setSettingsOpen, setWorktreesOpen, useWindow } from './window-store'

const OTHER: HostKey = 'ssh:other@box.example.com'
const ON_BOX = uuid(3)

beforeEach(() => {
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value) }, removeItem: (key: string) => { kept.delete(key) } })
  useWindow.setState(useWindow.getInitialState(), true)
  useNewWorkHosts.setState({ settled: null, last: null })
  connected(HERE, { conversations: byId(chat(1, 'Here')) })
  connected(BOX, { conversations: byId(chat(3, 'Box')) })
  tellHosts(told(BOX), told(HERE))
})
afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
  vi.unstubAllGlobals()
})

const inFront = (id: string) => useWindow.setState({ section: 'conversations', selectedConversationId: id })

it.each([
  ['the first that answers, with nothing to go by', {}, HERE],
  ['the one in front', { front: ON_BOX }, BOX],
  ['the one last created on, over the one in front', { last: HERE, front: ON_BOX }, HERE],
  ['the one settled on, over both', { settled: BOX, last: HERE, front: uuid(1) }, BOX],
  ['not the one settled on while it is out of reach', { settled: BOX, last: HERE, down: BOX }, HERE],
  ['not the one last created on while it is out of reach', { last: BOX, down: BOX }, HERE],
  ['not the one in front while it is out of reach', { front: ON_BOX, down: BOX }, HERE],
  ['not one that speaks another version', { settled: BOX, old: BOX }, HERE]
] satisfies [string, { settled?: HostKey; last?: HostKey; front?: string; down?: HostKey; old?: HostKey }, HostKey][])('starts something new on %s', (_, { settled, last, front, down, old }: { settled?: HostKey; last?: HostKey; front?: string; down?: HostKey; old?: HostKey }, expected) => {
  if (front) inFront(front)
  if (settled) settleNewWorkHost(settled)
  if (last) createdOn(last)
  if (down) outOfReach(down)
  tellHosts(...[BOX, HERE].map((key) => told(key, key === down ? 'interrupted' : 'up', key === old ? { mismatch: 'backend' } : {})))
  expect(hostForNew()).toBe(expected)
})

it('is back on the one settled on once it answers again', () => {
  settleNewWorkHost(BOX)
  tellHosts(told(HERE), told(BOX, 'interrupted'))
  expect(hostForNew()).toBe(HERE)
  tellHosts(told(HERE), told(BOX))
  expect(hostForNew()).toBe(BOX)
  settleNewWorkHost(null)
  expect(hostForNew()).toBe(HERE)
})

it('finds a server settled on by its id under another address', () => {
  const id = '11111111-2222-4333-8444-555555555555'
  learnOwner(BOX, id, [])
  settleNewWorkHost(BOX)
  removeHost(BOX)
  learnOwner(OTHER, id, [])
  connected(OTHER)
  tellHosts(told(HERE), told(OTHER))
  expect(hostForNew()).toBe(OTHER)
})

it('opens settings on the host last chosen, else the one in front, else this machine', () => {
  setSettingsOpen(true)
  expect(configurationHost()).toBe(HERE)
  setSettingsOpen(false)
  inFront(ON_BOX)
  setSettingsOpen(true)
  expect(configurationHost()).toBe(BOX)
  chooseConfigurationHost(HERE)
  setSettingsOpen(false)
  setSettingsOpen(true)
  expect(configurationHost()).toBe(HERE)
  // The next configuration page opens on it too.
  setWorktreesOpen(true)
  expect(configurationHost()).toBe(HERE)
})

it('opens settings for a host by name, whatever was chosen, and leaves the choice be', () => {
  chooseConfigurationHost(HERE)
  openHostSettings(BOX, 'model-providers')
  expect(useWindow.getState()).toMatchObject({ settingsOpen: true, settingsSection: 'model-providers', configurationHost: BOX, configurationChoice: HERE })
  // Already open on another host.
  openHostSettings(HERE, 'agents')
  expect(configurationHost()).toBe(HERE)
  setSettingsOpen(false)
  setWorktreesOpen(true)
  rememberConfigurationHost(BOX)
  expect(configurationHost()).toBe(BOX)
})

it('lists those switched on, this machine first, and marks which can be worked on', () => {
  const hosts = hostsToChoose([told(BOX, 'interrupted'), told(OTHER, 'up', { on: false }), told(HERE)])
  expect(hosts.map(({ key }) => key)).toEqual([HERE, BOX])
  expect(hosts.map(answers)).toEqual([true, false])
})
