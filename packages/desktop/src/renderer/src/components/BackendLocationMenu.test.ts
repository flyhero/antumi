import '../test-dom'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { hostStatus } from '../backend-location-labels'
import { setLocale } from '../i18n'
import { renderToStaticMarkup } from '../test-host'
import { tellHosts, told } from '../test-hosts-told'
import { BOX, HERE } from '../test-two-hosts'
import { BackendLocationMenu } from './BackendLocationMenu'

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})

const again = told('ssh:other-alias', 'off', { on: true, sameAs: BOX })
const menu = () => renderToStaticMarkup(createElement(BackendLocationMenu))
beforeEach(() => setLocale('zh-CN'))
afterEach(() => tellHosts())

it('counts a computer once, however many ways it is reached', () => {
  tellHosts(told(HERE), told(BOX), again)
  expect(menu()).toContain('已连接 2/2')
  // The dot is for one that needs looking at.
  expect(menu()).not.toContain('agent-status-dot')
  tellHosts(told(HERE), told(BOX, 'interrupted'), again)
  expect(menu()).toContain('已连接 1/2')
  tellHosts(told(HERE, 'off', { on: false }), told(BOX), again)
  expect(menu()).toContain('服务器 dev@box.example.com')
})

it('says in its row which computer it is', () => {
  tellHosts(told(HERE), told(BOX), again)
  expect(hostStatus(again)).toBe('和「服务器 dev@box.example.com」是同一台电脑')
})
