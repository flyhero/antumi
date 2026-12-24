import { afterEach, beforeEach, expect, it } from 'vitest'
import type { HostKey } from '../../shared/backend-location'
import { showEveryHost, showHost, shownHosts, startHostFilters } from './host-filter'
import { tellHostLinks, useHostLinks, type HostLink } from './host-links'
import { usePreferences } from './preferences'

const HERE: HostKey = 'local'
const BOX: HostKey = 'ssh:dev@box'
const NAS: HostKey = 'ssh:dev@nas'
const link = (key: HostKey, state: HostLink['state'] = 'up'): HostLink => ({ key, name: null, state })
const hidden = () => usePreferences.getState().boardHiddenHosts
const now = (...hosts: HostKey[]) => shownHosts(hosts, hidden())

let stop = () => {}
beforeEach(() => {
  usePreferences.setState(usePreferences.getInitialState(), true)
  useHostLinks.setState({}, true)
  stop = startHostFilters()
})
afterEach(() => stop())

it('shows a computer connected later, whatever others are left out', () => {
  showHost('boardHiddenHosts', now(HERE, BOX), BOX, false)
  expect(now(HERE, BOX)).toMatchObject({ shown: [HERE], narrowed: true })
  expect(now(HERE, BOX, NAS).shown).toEqual([HERE, NAS])
})

it('narrows nothing with one computer, or with none but those left out', () => {
  usePreferences.setState({ boardHiddenHosts: [BOX, NAS] })
  expect(now(BOX)).toEqual({ hosts: [BOX], shown: [BOX], narrowed: false })
  expect(now(BOX, NAS)).toMatchObject({ shown: [BOX, NAS], narrowed: false })
  // Left out from there, it is that one alone, as the menu then showed both.
  showHost('boardHiddenHosts', now(BOX, NAS), NAS, false)
  expect(now(BOX, NAS).shown).toEqual([BOX])
})

it('keeps one that is off or out of reach left out, and forgets one taken off the list', () => {
  tellHostLinks([link(HERE), link(BOX), link(NAS)])
  showHost('boardHiddenHosts', now(HERE, BOX, NAS), BOX, false)
  tellHostLinks([link(HERE), link(BOX, 'off'), link(NAS)])
  showHost('boardHiddenHosts', now(HERE, NAS), NAS, false)
  expect([...hidden()].sort()).toEqual([BOX, NAS])
  tellHostLinks([link(HERE), link(BOX, 'interrupted'), link(NAS)])
  expect(hidden()).toHaveLength(2)
  tellHostLinks([link(HERE), link(NAS)])
  expect(hidden()).toEqual([NAS])
  showEveryHost('boardHiddenHosts')
  expect(hidden()).toEqual([])
})
