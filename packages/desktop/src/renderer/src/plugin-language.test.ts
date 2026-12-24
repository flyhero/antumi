import { afterEach, expect, it, vi } from 'vitest'
import { setLocale } from './i18n'
import { followPluginLanguage } from './plugin-language'

afterEach(() => setLocale('zh-CN'))

it('tells core the interface language each time it changes, until the connection closes', async () => {
  let close = () => {}
  const call = vi.fn(async () => [])
  followPluginLanguage({ call: call as never, closed: new Promise((resolve) => { close = resolve }) })
  setLocale('zh-CN')
  expect(call).not.toHaveBeenCalled()
  setLocale('en')
  expect(call.mock.calls).toEqual([['plugins.list', { language: 'en' }]])
  close()
  await new Promise((resolve) => setTimeout(resolve))
  setLocale('zh-CN')
  expect(call).toHaveBeenCalledTimes(1)
})
