import '../test-dom'
import { createElement } from 'react'
import { EnvironmentCheck } from '@antumi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { HostScope } from '../host-scope'
import { hostKeys, removeHost } from '../hosts'
import { setLocale } from '../i18n'
import { renderToStaticMarkup } from '../test-host'
import { tellHosts, told } from '../test-hosts-told'
import { BOX, connected, HERE } from '../test-two-hosts'
import { EnvironmentNotice } from './EnvironmentNotice'

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})

afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

const notice = (host: typeof HERE) => renderToStaticMarkup(createElement(HostScope, { host }, createElement(EnvironmentNotice)))
const environment = { checks: [EnvironmentCheck.parse({ tool: 'git', status: 'missing', version: null, path: null, signedIn: null })], searchPath: [], checkedAt: 0 }

it('says which computer nothing can run on, where there are several', () => {
  setLocale('en')
  for (const host of [HERE, BOX]) connected(host, { environment })
  tellHosts(told(HERE), told(BOX))
  expect(notice(BOX)).toContain('<span class="host-mark-name">box</span>')
  expect(notice(HERE)).toContain('<span class="host-mark-name">This computer</span>')
  removeHost(BOX)
  tellHosts(told(HERE))
  expect(notice(HERE)).toContain('Git not found')
  expect(notice(HERE)).not.toContain('host-mark')
})
