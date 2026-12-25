import { describe, expect, it } from 'vitest'
import { PluginManifest } from '@antumi/protocol'
import { inspection, type Installed } from './plugin-record'

const manifest = (version: string, mcpServers: unknown[]) => PluginManifest.parse({
  id: 'demo.tools', name: 'Demo', description: 'Demo tools', version, engines: { antumi: '>=0.1.0' },
  contributes: { mcpServers, skills: [{ path: 'skills/review' }] }
})
const docs = { name: 'demo_docs', url: 'https://mcp.example.com/mcp' }

describe('inspection', () => {
  it('names the MCP servers a package brings before it is installed, and only what it adds after', () => {
    const next = manifest('1.1.0', [docs, { name: 'demo_more', url: 'https://more.example.com/mcp' }])
    const fresh = inspection({ manifest: next }, undefined)
    expect(fresh.added).toBeUndefined()
    expect(fresh.mcpServers).toEqual([docs, { name: 'demo_more', url: 'https://more.example.com/mcp' }])
    expect(fresh.contributions).toContainEqual({ kind: 'skill', name: 'skills/review' })

    const installed: Installed = { manifest: manifest('1.0.0', [docs]), origin: { kind: 'local', path: '/p' }, enabled: true, versions: ['1.0.0'] }
    const update = inspection({ manifest: next }, installed)
    expect(update.mcpServers).toBeUndefined()
    expect(update.added?.mcpServers).toEqual([{ name: 'demo_more', url: 'https://more.example.com/mcp' }])
  })
})
