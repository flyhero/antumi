import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { setLocale } from '../i18n'
import { PluginRecordsUnreadable } from './PluginRecordsUnreadable'

afterEach(() => setLocale('zh-CN'))
const drawn = (cause: 'newer' | 'broken') => renderToStaticMarkup(createElement(PluginRecordsUnreadable, { unreadable: { file: '/home/me/.antumi/plugins/active.json', cause, detail: 'Unexpected end of JSON input' } }))

describe('plugin records core cannot read', () => {
  it('says why, in which file, and what to do', () => {
    setLocale('zh-CN')
    expect(drawn('broken')).toContain('/home/me/.antumi/plugins/active.json')
    expect(drawn('broken')).toContain('Unexpected end of JSON input')
    expect(drawn('broken')).toContain('记录文件损坏了')
    expect(drawn('newer')).toContain('更新版本的 Antumi')
    expect(drawn('newer')).not.toContain('记录文件损坏了')
  })
})
