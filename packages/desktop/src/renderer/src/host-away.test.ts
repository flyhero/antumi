import { container, type FakeElement } from './test-dom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { HostAway } from './components/HostAway'
import { HostScope } from './host-scope'
import { hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { tellHosts, told } from './test-hosts-told'
import { BOX, connected, HERE, outOfReach } from './test-two-hosts'

let root: Root
let page: FakeElement

beforeEach(() => {
  setLocale('en')
  for (const host of [HERE, BOX]) connected(host)
  tellHosts(told(HERE), told(BOX))
  const made = container()
  page = made.node
  root = createRoot(made.element)
  act(() => root.render(createElement(HostScope, { host: BOX }, createElement(HostAway))))
})
afterEach(() => {
  act(() => root.unmount())
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

it('does not call a computer connected whose Antumi has yet to answer', () => {
  expect(page.textContent).toBe('')
  act(() => outOfReach(BOX))
  expect(page.textContent).toContain('Connecting to box')
  expect(page.textContent).not.toContain('Connected')
})
