import { createElement, type ComponentProps } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { PluginMarketDialog } from './PluginMarketDialog'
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
const market = (props: Partial<ComponentProps<typeof PluginMarketDialog>>) => renderToStaticMarkup(createElement(PluginMarketDialog, {
  market: null, loading: false, installedIds: new Set<string>(), ready: true, busy: false, installing: false, status: null,
  refusal: { id: 'demo.one', reason }, onLoad: nothing, onInstall: nothing, onClose: nothing, ...props
}))

describe('why an install was refused', () => {
  it('is said in the market, over the list and that entry', () => {
    expect(market({})).toContain(alert)
    expect(market({ initialId: 'demo.one' })).toContain(alert)
  })

  it('is not said over another entry', () => {
    expect(market({ initialId: 'demo.two' })).not.toContain(reason)
  })

  it('is said in the recommended list', () => {
    const html = renderToStaticMarkup(createElement(PluginRecommendedDialog, { entries: [], plugins: [], busy: false, refusal: reason, onInstall: nothing, onClose: nothing }))
    expect(html).toContain(alert)
  })
})
