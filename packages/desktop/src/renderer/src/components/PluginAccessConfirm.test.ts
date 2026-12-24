import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { PluginInspection } from '@antumi/protocol'
import { KeptDataChoice, PluginReview } from './PluginAccessConfirm'

vi.hoisted(() => {
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('window', { antumi: undefined, matchMedia, addEventListener() {}, removeEventListener() {} })
  vi.stubGlobal('matchMedia', matchMedia)
})

const inspection: PluginInspection = {
  id: 'demo.tools', version: '1.0.0', name: 'Demo', code: false, sources: [], pages: [],
  contributions: [{ kind: 'mcpServer', name: 'demo_docs' }, { kind: 'skill', name: 'skills/review' }, { kind: 'chatCommand', name: 'triage' }]
}
const drawn = (each: PluginInspection) => renderToStaticMarkup(createElement(PluginReview, { inspection: each }))

describe('PluginReview', () => {
  it('lists where MCP servers send calls, and the skills and commands beside them', () => {
    const shown = drawn({ ...inspection, mcpServers: [{ name: 'demo_docs', url: 'https://mcp.example.com/mcp' }] })
    expect(shown).toContain('https://mcp.example.com/mcp')
    expect(shown.match(/demo_docs/g)).toHaveLength(1)
    expect(shown).toContain('review')
    expect(shown).toContain('triage')
  })

  it('still names the servers a core from before gives only as contributions', () => {
    expect(drawn(inspection)).toContain('demo_docs')
  })
})

describe('data another plugin left under the id', () => {
  it('is used or deleted only as the user picks: neither to begin with, and one required', () => {
    const shown = renderToStaticMarkup(createElement(KeptDataChoice, { onPick: () => {} }))
    expect(shown.match(/type="radio"/g)).toHaveLength(2)
    expect(shown.match(/required=""/g)).toHaveLength(2)
    expect(shown).not.toContain('checked')
  })
})
