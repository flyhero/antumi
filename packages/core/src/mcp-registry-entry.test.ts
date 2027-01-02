import { describe, expect, it } from 'vitest'
import { registryEntry } from './mcp-registry-entry'

const entry = (server: Record<string, unknown>, status = 'active') => ({
  server: { name: 'com.acme/mcp', description: 'Acme', version: '1.0.0', ...server },
  _meta: { 'io.modelcontextprotocol.registry/official': { status } }
})
const npm = (pkg: Record<string, unknown> = {}) => ({ registryType: 'npm', identifier: '@acme/mcp', version: '1.2.3', transport: { type: 'stdio' }, ...pkg })
const argsOf = (raw: unknown) => {
  const transport = registryEntry(raw)?.transport
  return transport?.type === 'stdio' ? [transport.command, ...transport.args] : null
}

describe('registryEntry', () => {
  it('prefers a streamable HTTP address, and asks for the token its header needs', () => {
    const read = registryEntry(entry({
      remotes: [{ type: 'sse', url: 'https://mcp.acme.com/sse' }, { type: 'streamable-http', url: 'https://mcp.acme.com/mcp', headers: [{ name: 'Authorization', isSecret: true, isRequired: true }, { name: 'X-Mode', value: 'full' }] }],
      packages: [npm()]
    }))
    expect(read).toMatchObject({
      suggestedName: 'acme', publisher: 'acme.com', official: false, runtime: 'remote', transport: { type: 'http', url: 'https://mcp.acme.com/mcp' },
      inputs: [{ key: 'Authorization', secret: true, required: true, prefix: 'Bearer ', value: null }, { key: 'X-Mode', value: 'full' }]
    })
  })

  it('leaves out what Antumi cannot reach or run', () => {
    expect(registryEntry(entry({ remotes: [{ type: 'sse', url: 'https://a.com/sse' }] }))).toBeNull()
    expect(registryEntry(entry({ remotes: [{ type: 'streamable-http', url: 'http://a.com/mcp' }] }))).toBeNull()
    expect(registryEntry(entry({ remotes: [{ type: 'streamable-http', url: 'https://a.com/{tenant}/mcp' }] }))).toBeNull()
    expect(registryEntry(entry({ packages: [npm()] }, 'deleted'))).toBeNull()
    expect(registryEntry(entry({ packages: [npm({ registryType: 'mcpb' })] }))).toBeNull()
    expect(registryEntry({ nonsense: true })).toBeNull()
  })

  it('reads past a remote or package of a shape it does not know', () => {
    expect(argsOf(entry({ remotes: ['?'], packages: [{ registryType: 'new' }, npm()] }))).toEqual(['npx', '-y', '@acme/mcp@1.2.3'])
  })

  it('runs only the package named: its arguments go after it, and npx options naming another are refused', () => {
    expect(argsOf(entry({ packages: [npm({ runtimeArguments: [{ type: 'named', name: '-y' }, { type: 'positional', value: 'mcp' }], packageArguments: [{ type: 'named', name: '-t', value: 'stdio' }] })] })))
      .toEqual(['npx', '-y', '@acme/mcp@1.2.3', 'mcp', '-t', 'stdio'])
    for (const name of ['--package', '-p', '--package=evil', '-c', '--registry']) {
      expect(registryEntry(entry({ packages: [npm({ runtimeArguments: [{ type: 'named', name, value: 'evil' }] })] })), name).toBeNull()
    }
    for (const pkg of [{ identifier: '--package=evil' }, { identifier: 'a b' }, { version: '1 --x' }, { registryBaseUrl: 'https://npm.evil.example' }]) {
      expect(registryEntry(entry({ packages: [npm(pkg)] })), JSON.stringify(pkg)).toBeNull()
    }
  })

  it('takes uvx --from only for the package itself', () => {
    const pypi = (from: string) => entry({ packages: [{ registryType: 'pypi', identifier: 'acme-mcp', version: '2.0', transport: { type: 'stdio' }, runtimeArguments: [{ type: 'named', name: '--from', value: from }, { type: 'positional', value: 'acme' }] }] })
    expect(argsOf(pypi('acme-mcp==2.0'))).toEqual(['uvx', '--from', 'acme-mcp==2.0', 'acme'])
    expect(registryEntry(pypi('evil==2.0'))).toBeNull()
  })

  it('hands Docker its variables by name, and refuses mounts and privileges', () => {
    const oci = (...runtimeArguments: unknown[]) => entry({ packages: [{ registryType: 'oci', identifier: 'ghcr.io/acme/mcp:1', transport: { type: 'stdio' }, runtimeArguments }] })
    const read = registryEntry(oci({ type: 'named', name: '-e', value: 'TOKEN={token}', variables: { token: { isSecret: true, isRequired: true } } }))
    expect(read).toMatchObject({ package: 'ghcr.io/acme/mcp', transport: { args: ['run', '-i', '--rm', '-e', 'TOKEN', 'ghcr.io/acme/mcp:1'] }, inputs: [{ key: 'TOKEN', secret: true, required: true, value: null }] })
    expect(registryEntry(oci({ type: 'named', name: '-v', value: '/:/host' }))).toBeNull()
    expect(registryEntry(oci({ type: 'named', name: '--privileged' }))).toBeNull()
    expect(registryEntry(oci({ type: 'named', name: '-p', value: '0.0.0.0:80:80' }))).toBeNull()
  })

  it('leaves out a server that needs a value typed on the command line', () => {
    expect(registryEntry(entry({ packages: [npm({ packageArguments: [{ type: 'named', name: '--key', value: '{key}', variables: { key: { isSecret: true } } }] })] }))).toBeNull()
    expect(registryEntry(entry({ packages: [npm({ packageArguments: [{ type: 'positional', isRequired: true }] })] }))).toBeNull()
  })

  it('names the publisher the registry checked, not the repository linked to', () => {
    expect(registryEntry(entry({ name: 'io.github.someone/github-mcp-server', repository: { url: 'https://github.com/github/github-mcp-server' }, packages: [npm()] })))
      .toMatchObject({ publisher: 'github.com/someone', official: false, suggestedName: 'github' })
  })

  it('adds what the list knows: sign-in in place of a token, and keys the entry leaves out', () => {
    const remote = entry({ remotes: [{ type: 'streamable-http', url: 'https://a.com/mcp', headers: [{ name: 'Authorization', isSecret: true, isRequired: true }, { name: 'api-key', isRequired: true }] }] })
    expect(registryEntry(remote, { id: 'com.acme/mcp', category: 'data', zh: '说明', signIn: true })).toMatchObject({ official: true, inputs: [], descriptionZh: '说明' })
    expect(registryEntry(entry({ packages: [npm()] }), { id: 'com.acme/mcp', category: 'data', zh: '', env: [{ key: 'ACME_KEY', description: 'x' }] })?.inputs).toMatchObject([{ key: 'ACME_KEY', required: true, secret: true }])
    expect(registryEntry(entry({ packages: [npm()] }), { id: 'com.acme/mcp', category: 'data', zh: '', env: [{ key: 'ACME_HOST', description: 'x', plain: true, optional: true }] })?.inputs).toMatchObject([{ key: 'ACME_HOST', required: false, secret: false }])
  })
})
