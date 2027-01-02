import { createElement, type ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { PinnedPluginEntry } from '@antumi/protocol'
import { marketApproval } from '../plugin-approval'
import { marketRows } from '../plugin-market-view'
import { PluginMarketCard } from './PluginMarketCard'
import { PluginMarketDetailDialog } from './PluginMarketDetail'
import { PluginRecommendedDialog } from './PluginRecommendedDialog'
import { renderToStaticMarkup } from '../test-host'

vi.hoisted(() => {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('window', { antumi: undefined, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
})

const reason = 'needs a newer Antumi'
const alert = `<p class="modal-error" role="alert">${reason}</p>`
const nothing = () => {}
const [row] = marketRows([{ id: 'demo.one', name: 'One', description: '说明', descriptionEn: 'About', repository: 'acme/one' }], new Set())
if (!row) throw new Error('no row')
const details = (props: Partial<ComponentProps<typeof PluginMarketDetailDialog>>) => renderToStaticMarkup(createElement(PluginMarketDetailDialog, {
  row, busy: false, working: false, status: null, refusal: reason, onInstall: nothing, onClose: nothing, ...props
}))

describe('market download counts', () => {
  it('shows even zero on the card and in details, but omits missing statistics', () => {
    for (const downloads of [null, 0, 47]) {
      const entry = { ...row, downloads }
      const card = renderToStaticMarkup(createElement(PluginMarketCard, { row: entry, busy: false, working: false, onOpen: nothing, onInstall: nothing, onUpdate: nothing }))
      const dialog = details({ row: entry })
      expect(card.includes('market-downloads')).toBe(downloads !== null)
      if (downloads !== null) {
        expect(card).toContain(`>${downloads}</span>`)
        expect(dialog).toContain(`<dd>${downloads}</dd>`)
      } else expect(dialog).not.toContain('<dd>0</dd>')
    }
  })
})

describe('what the market says before an install', () => {
  it('names a process that stays and being asked about members, and approves both', () => {
    const entry = PinnedPluginEntry.parse({
      id: 'acme.guard', name: 'Guard', description: '说明', descriptionEn: 'About', author: 'acme', repository: 'acme/guard', tag: 'v1.0.0', version: '1.0.0',
      asset: 'guard-1.0.0.zip', sha256: 'a'.repeat(64), code: true, contributes: ['background', 'beforeTool'], members: true, access: {}, scanned: { at: '2027-01-01', rules: 23 }
    })
    const [pinned] = marketRows([entry], new Set())
    if (!pinned) throw new Error('no row')
    const shown = details({ row: pinned })
    expect(shown).toContain('一直运行的后台')
    expect(shown).toContain('团队成员和委派成员动手前也会先问它')
    expect(marketApproval(entry)).toMatchObject({ background: true, members: true })
    const plain = { ...entry, contributes: ['beforeTool'], members: undefined }
    expect(marketApproval(plain)).not.toHaveProperty('background')
    expect(marketApproval(plain)).not.toHaveProperty('members')
  })
})

describe('why an install was refused', () => {
  it('is said in the details of the entry', () => {
    expect(details({})).toContain(alert)
    expect(details({ refusal: null })).not.toContain('modal-error')
  })

  it('is preceded by the environment variables a listed plugin reads', () => {
    const [pinned] = marketRows([{
      id: 'acme.one', name: 'One', description: '说明', descriptionEn: 'About', author: 'acme', repository: 'acme/one', tag: '1.0.0', version: '1.0.0', asset: 'one-1.0.0.zip',
      sha256: 'a'.repeat(64), code: true, contributes: ['sources'], access: { antumi: [], network: ['https://api.example.org'], files: [{ mode: 'read', path: 'README.md' }], processes: ['git'] }, scanned: { at: '2026-12-30', rules: 21 }, env: ['ACME_TOKEN']
    }], new Set())
    if (!pinned) throw new Error('no row')
    const html = details({ row: pinned })
    for (const value of ['ACME_TOKEN', 'https://api.example.org', 'README.md', 'git', 'v1.0.0']) expect(html).toContain(value)
    expect(html.match(/class="plugin-notice-group"/g)).toHaveLength(4)
  })

  it('is said in the recommended list', () => {
    const html = renderToStaticMarkup(createElement(PluginRecommendedDialog, { entries: [], plugins: [], busy: false, refusal: reason, onInstall: nothing, onClose: nothing }))
    expect(html).toContain(alert)
  })
})
