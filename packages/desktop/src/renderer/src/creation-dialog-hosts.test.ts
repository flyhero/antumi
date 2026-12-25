import './test-dom'
import { createElement, type ReactElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { HostKey } from '../../shared/backend-location'
import { DelegationDialog } from './components/AgentDelegation'
import { CreatePullRequestDialog } from './components/CreatePullRequestDialog'
import { ProjectConfigDialog } from './components/ProjectConfigDialog'
import { HostScope } from './host-scope'
import { hostKeys, removeHost } from './hosts'
import { setLocale } from './i18n'
import { renderToStaticMarkup } from './test-host'
import { tellHosts, told } from './test-hosts-told'
import { BOX, chat, connected, HERE, task } from './test-two-hosts'

vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  const live = <T>(initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector?: (state: T) => unknown) => selector ? selector(store.getState()) : store.getState(), store)
  }
  return { ...zustand, create: <T>(initializer?: StateCreator<T>) => initializer ? live(initializer) : live }
})

const nothing = () => {}
const DIALOGS: Record<string, () => ReactElement> = {
  'handing work to an agent': () => createElement(DelegationDialog, { conversation: chat(1, 'Chat'), onClose: nothing, onHistory: nothing }),
  'a pull request': () => createElement(CreatePullRequestDialog, { task: task(2, 'Task'), close: nothing }),
  'a project\'s configuration': () => createElement(ProjectConfigDialog, { projectPath: '/code/app', onClose: nothing, onSaved: nothing })
}
const title = (host: HostKey, dialog: ReactElement) => /<h2.*?<\/h2>(.*?)<(?:button|p)/s.exec(renderToStaticMarkup(createElement(HostScope, { host }, dialog)))?.[1] ?? ''

beforeEach(() => {
  setLocale('en')
  connected(HERE)
  connected(BOX)
  tellHosts(told(HERE), told(BOX))
})
afterEach(() => {
  tellHosts()
  for (const host of hostKeys()) removeHost(host)
})

it.each(Object.entries(DIALOGS))('names the computer in the dialog of %s, which covers the page that does', (_, dialog) => {
  expect(title(BOX, dialog())).toContain('host-mark-name">box<')
  expect(title(HERE, dialog())).toContain('host-mark-name">This computer<')
  tellHosts(told(HERE))
  expect(title(HERE, dialog())).not.toContain('host-mark')
})
