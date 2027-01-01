import { describe, expect, it } from 'vitest'
import type { McpRegistryEntry, McpServer } from '@antumi/protocol'
import { entryAdded } from './McpDiscover'
import { draftOfEntry, inputOf } from './McpSettingsSection'

const input = (key: string, extra: Partial<McpRegistryEntry['inputs'][number]> = {}) => ({ key, description: null, secret: false, required: false, value: null, placeholder: null, prefix: null, ...extra })
const entry = (extra: Partial<McpRegistryEntry> = {}): McpRegistryEntry => ({
  id: 'com.acme/mcp', title: 'Acme', suggestedName: 'acme', publisher: 'acme.com', official: false, description: '', descriptionZh: null, version: '1', link: null, category: null,
  runtime: 'npx', package: '@acme/mcp', transport: { type: 'stdio', command: 'npx', args: ['-y', '@acme/mcp@1.0.0'] }, inputs: [], ...extra
})
const server = (name: string, transport: McpServer['transport']): McpServer => ({ name, enabled: true, agents: [], transport, createdAt: 1, updatedAt: 1 })
const command = (...args: string[]) => server('acme', { type: 'stdio', command: 'npx', args, cwd: null, envKeys: [] })

describe('a registry entry in the form', () => {
  it('sends what is filled, leaves out an optional key left blank, and adds the prefix once', () => {
    const draft = draftOfEntry(entry({ transport: { type: 'http', url: 'https://a.com/mcp' }, inputs: [input('Authorization', { secret: true, required: true, prefix: 'Bearer ' }), input('X-Mode', { value: 'full' }), input('X-Other')] }), [])
    const fill = (value: string) => inputOf({ ...draft, secrets: draft.secrets.map((secret) => (secret.key === 'Authorization' ? { ...secret, value } : secret)) }).transport
    const sent = { type: 'http', headers: [{ key: 'Authorization', value: 'Bearer abc' }, { key: 'X-Mode', value: 'full' }] }
    expect(fill('abc')).toMatchObject(sent)
    expect(fill('Bearer abc')).toMatchObject(sent)
  })

  it('tucks away only what is optional, no secret and unset', () => {
    const draft = draftOfEntry(entry({ inputs: [input('A'), input('B', { secret: true }), input('C', { required: true }), input('D', { value: 'x' })] }), [])
    expect(draft.secrets.filter((secret) => secret.tucked).map((secret) => secret.key)).toEqual(['A'])
  })

  it('takes a name no server has', () => {
    expect(draftOfEntry(entry(), [command(), { ...command(), name: 'acme-2' }]).name).toBe('acme-3')
  })
})

it('knows a server already added, at another version too', () => {
  expect(entryAdded(entry(), [command('-y', '@acme/mcp@0.9.0')])).toBe(true)
  expect(entryAdded(entry(), [command('-y', '@acme/mcp')])).toBe(true)
  expect(entryAdded(entry(), [command('-y', '@acme/mcp-other@1.0.0')])).toBe(false)
  expect(entryAdded(entry({ transport: { type: 'http', url: 'https://a.com/mcp/' } }), [server('a', { type: 'http', url: 'https://a.com/mcp', headerKeys: [] })])).toBe(true)
})
