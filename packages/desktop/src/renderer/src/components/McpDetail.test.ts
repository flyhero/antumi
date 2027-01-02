import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { McpRegistryEntry } from '@antumi/protocol'
import { renderToStaticMarkup } from '../test-host'
import { McpDetailDialog } from './McpDetail'

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})

const input = (key: string, required: boolean) => ({ key, description: `${key} 的说明`, secret: true, required, value: null, placeholder: null, prefix: null })
const entry = (extra: Partial<McpRegistryEntry> = {}): McpRegistryEntry => ({
  id: 'com.acme/mcp', title: 'Acme', suggestedName: 'acme', publisher: 'acme.com', official: false, description: '', descriptionZh: null, version: '1.2.0', link: null, category: null,
  runtime: 'npx', package: '@acme/mcp', transport: { type: 'stdio', command: 'npx', args: ['-y', '@acme/mcp@1.2.0'] }, inputs: [], ...extra
})
const shown = (value: McpRegistryEntry, added = false) => renderToStaticMarkup(createElement(McpDetailDialog, { entry: value, description: '说明', added, onAdd: () => {}, onShowAdded: () => {}, onClose: () => {} }))

describe('McpDetailDialog', () => {
  it('shows the whole command, and warns that nobody reviewed it', () => {
    const html = shown(entry())
    expect(html).toContain('npx -y @acme/mcp@1.2.0</code>')
    expect(html).toContain('未经 Antumi 审核')
    expect(html).toContain('不用准备密钥')
  })

  it('tells what must be filled in from what may be', () => {
    const html = shown(entry({ inputs: [input('ACME_KEY', true), input('ACME_MODE', false)] }))
    const [before, after] = html.split('<details')
    expect(before).toContain('ACME_KEY')
    expect(before).not.toContain('ACME_MODE')
    expect(after).toContain('1 项可选设置')
    expect(after).toContain('ACME_MODE')
  })

  it('does not say no key is needed when one may be among the optional settings', () => {
    const html = shown(entry({ inputs: [input('ACME_URL', false)] }))
    expect(html).toContain('可能在下面的可选设置里')
    expect(html).not.toContain('不用准备密钥')
  })

  it('shows the address of a remote one, and no warning on a listed one', () => {
    const html = shown(entry({ official: true, runtime: 'remote', package: null, transport: { type: 'http', url: 'https://mcp.acme.com/mcp' } }), true)
    expect(html).toContain('https://mcp.acme.com/mcp</code>')
    expect(html).not.toContain('未经 Antumi 审核')
    expect(html).toContain('>已添加</button>')
    expect(html).toContain('aria-label="官方"')
    expect(shown(entry())).not.toContain('aria-label="官方"')
  })
})
