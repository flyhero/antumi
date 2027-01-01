import { z } from 'zod'
import { McpEnvKey, McpHeaderName, McpTransport, type McpRegistryEntry, type McpRegistryInput } from '@antumi/protocol'
import { suggestedMcpName } from './mcp-import'

// Reads one entry of the MCP Registry (its server.json) into something Antumi can run: a remote
// streamable HTTP address first, else a package for npx, uvx or Docker. Anyone may publish there,
// so what would run something other than the package named, or reach further into the computer
// than starting it, is not taken.

// What Antumi's own list adds to an entry.
export type McpListing = {
  id: string
  category: string
  zh: string
  name?: string
  title?: string
  keywords?: readonly string[]
  // Signs in through the browser, so the key headers its entry asks for are left out.
  signIn?: boolean
  // Keys the service cannot do without, though its entry does not say so.
  required?: readonly string[]
  // Environment variables its entry leaves out.
  env?: readonly { key: string; description: string; plain?: boolean; optional?: boolean }[]
  // An address used in place of the entry's own.
  url?: string
}

const Variable = z.looseObject({ value: z.string().optional(), default: z.string().optional(), isSecret: z.boolean().optional(), isRequired: z.boolean().optional(), description: z.string().optional() })
const Input = Variable.extend({ placeholder: z.string().optional(), variables: z.record(z.string(), Variable).optional() })
type Input = z.infer<typeof Input>
const KeyValue = Input.extend({ name: z.string() })
type KeyValue = z.infer<typeof KeyValue>
const Argument = Input.extend({ type: z.enum(['positional', 'named']), name: z.string().optional(), format: z.string().optional() })
type Argument = z.infer<typeof Argument>
const list = <T extends z.ZodType>(item: T) => z.array(item).nullish().transform((items) => items ?? [])

const Remote = z.looseObject({ type: z.string(), url: z.string(), headers: list(KeyValue) })
const Package = z.looseObject({
  registryType: z.string(),
  registryBaseUrl: z.string().nullish(),
  identifier: z.string(),
  version: z.string().nullish(),
  transport: z.looseObject({ type: z.string() }),
  runtimeArguments: list(Argument),
  packageArguments: list(Argument),
  environmentVariables: list(KeyValue)
})
type Package = z.infer<typeof Package>

const OFFICIAL_META = 'io.modelcontextprotocol.registry/official'
const Entry = z.looseObject({
  server: z.looseObject({
    name: z.string().max(200).regex(/^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/),
    title: z.string().nullish(),
    description: z.string().nullish(),
    version: z.string().max(200),
    websiteUrl: z.string().nullish(),
    repository: z.looseObject({ url: z.string().nullish() }).nullish(),
    // Read one by one: a kind this version does not know must not hide the ones it does.
    remotes: list(z.unknown()),
    packages: list(z.unknown())
  }),
  _meta: z.looseObject({ [OFFICIAL_META]: z.looseObject({ status: z.string().optional() }).optional() }).nullish()
})

type Runnable = Pick<McpRegistryEntry, 'runtime' | 'package' | 'transport' | 'inputs'>

const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/
const NPM = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i
const PYPI = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
const IMAGE = /^[a-z0-9][a-z0-9._:/-]*(?:@sha256:[a-f0-9]{64})?$/i

// A value with each {variable} filled from what the entry fixes; null when one is the user's to give.
function filled(text: string, variables: Input['variables']): string | null {
  let missing = false
  const out = text.replace(/\{([^{}]+)\}/g, (_, name: string) => {
    const variable = variables?.[name]
    const value = variable?.isSecret ? undefined : variable?.value ?? variable?.default
    if (value === undefined) missing = true
    return value ?? ''
  })
  return missing ? null : out
}

// null: a value made of several parts the user would have to give, which one field cannot hold.
function readInput(item: KeyValue, bearer: boolean): McpRegistryInput | null {
  const base = {
    key: item.name, description: item.description?.trim() || null, secret: item.isSecret === true, required: item.isRequired === true,
    value: null, placeholder: item.placeholder ?? (item.isSecret ? null : item.default ?? null), prefix: null
  }
  if (item.value === undefined) {
    // A default a server must be told is sent; one it may be told, it has by itself.
    if (base.required && !base.secret && item.default !== undefined) return { ...base, value: item.default }
    return bearer && base.secret && item.name.toLowerCase() === 'authorization' ? { ...base, prefix: 'Bearer ' } : base
  }
  const fixed = filled(item.value, item.variables)
  if (fixed !== null) return { ...base, value: fixed }
  const one = /^([^{}]*)\{([^{}]+)\}$/.exec(item.value)
  if (!one) return null
  const variable = item.variables?.[one[2] ?? '']
  return {
    ...base,
    description: base.description ?? (variable?.description?.trim() || null),
    secret: base.secret || variable?.isSecret === true,
    required: base.required || variable?.isRequired === true,
    prefix: one[1] || null
  }
}

function readInputs(items: readonly KeyValue[], key: z.ZodType<string>, bearer = false): McpRegistryInput[] | null {
  const inputs: McpRegistryInput[] = []
  for (const item of items) {
    const input = key.safeParse(item.name).success && !inputs.some((each) => each.key === item.name) ? readInput(item, bearer) : null
    if (!input) return null
    inputs.push(input)
  }
  return inputs
}

// The words an argument puts on the command line; null when the user would have to give one, which
// any other program on the computer could read there.
function words(argument: Argument): string[] | null {
  const given = argument.value ?? (argument.isRequired ? argument.default : undefined)
  const value = given === undefined ? undefined : filled(given, argument.variables)
  if (value === null) return null
  if (argument.type === 'positional') return value === undefined ? (argument.isRequired ? null : []) : [value]
  if (!argument.name?.startsWith('-')) return null
  if (value !== undefined) return [argument.name, value]
  if (!argument.isRequired) return []
  return argument.format === 'boolean' ? [argument.name] : null
}

function allWords(items: readonly Argument[]): string[] | null {
  const out: string[] = []
  for (const item of items) {
    const next = words(item)
    if (!next) return null
    out.push(...next)
  }
  return out
}

function fromRemote(raw: unknown, listing: McpListing | undefined): Runnable | null {
  const remote = Remote.safeParse(raw).data
  if (remote?.type !== 'streamable-http' || remote.url.includes('{') || !URL.canParse(remote.url) || new URL(remote.url).protocol !== 'https:') return null
  const inputs = readInputs(listing?.signIn ? [] : remote.headers, McpHeaderName, true)
  return inputs && { runtime: 'remote', package: null, transport: { type: 'http', url: remote.url }, inputs }
}

const otherRegistry = (pkg: Package, own: string) => Boolean(pkg.registryBaseUrl) && pkg.registryBaseUrl?.replace(/\/+$/, '') !== own

function npm(pkg: Package, inputs: McpRegistryInput[]): Runnable | null {
  if (otherRegistry(pkg, 'https://registry.npmjs.org') || !NPM.test(pkg.identifier) || !pkg.version || !VERSION.test(pkg.version)) return null
  const given = pkg.runtimeArguments.filter((argument) => !(argument.type === 'named' && /^(?:-y|--yes)$/.test(argument.name ?? '')))
  // npx's own options can name another package or a shell command to run.
  if (given.some((argument) => argument.type === 'named' && /^(?:-p|-c|--package|--call|--registry|--userconfig|--prefix|--node-options|--script-shell)(?:=|$)/.test(argument.name ?? ''))) return null
  // Publishers put the package's own arguments here too. After the package they can only be its own.
  const args = allWords([...given, ...pkg.packageArguments])
  return args && { runtime: 'npx', package: pkg.identifier, transport: { type: 'stdio', command: 'npx', args: ['-y', `${pkg.identifier}@${pkg.version}`, ...args] }, inputs }
}

function pypi(pkg: Package, inputs: McpRegistryInput[]): Runnable | null {
  if (otherRegistry(pkg, 'https://pypi.org') || !PYPI.test(pkg.identifier) || !pkg.version || !VERSION.test(pkg.version)) return null
  const named = pkg.runtimeArguments.filter((argument) => argument.type === 'named')
  const from = named.find((argument) => argument.name === '--from')
  // --from names the package where its command goes by another name; it must be this package.
  if (named.some((argument) => argument !== from) || (from && from.value?.split(/[=@[<>~! ]/)[0]?.toLowerCase() !== pkg.identifier.toLowerCase())) return null
  const positional = allWords(pkg.runtimeArguments.filter((argument) => argument.type === 'positional'))
  const args = allWords(pkg.packageArguments)
  if (!positional || !args || (from && !/^[A-Za-z0-9]/.test(positional[0] ?? ''))) return null
  const run = from ? ['--from', `${pkg.identifier}==${pkg.version}`] : [`${pkg.identifier}@${pkg.version}`]
  return { runtime: 'uvx', package: pkg.identifier, transport: { type: 'stdio', command: 'uvx', args: [...run, ...positional, ...args] }, inputs }
}

function image(pkg: Package, declared: McpRegistryInput[]): Runnable | null {
  if (!IMAGE.test(pkg.identifier)) return null
  const inputs = [...declared]
  const options: string[] = []
  for (const argument of pkg.runtimeArguments) {
    if (argument.type === 'positional' ? argument.value === 'run' : /^(?:-i|--interactive|--rm)$/.test(argument.name ?? '')) continue
    // A published port only on this computer. Mounts, privileges and networks are not an unreviewed entry's to ask for.
    if (argument.type === 'named' && /^(?:-p|--publish)$/.test(argument.name ?? '') && /^127\.0\.0\.1:\d+:\d+$/.test(argument.value ?? '')) { options.push('-p', argument.value ?? ''); continue }
    const env = argument.type === 'named' && /^(?:-e|--env)$/.test(argument.name ?? '') ? /^([^=]+)=(.*)$/s.exec(argument.value ?? '') : null
    if (!env) return null
    // Given by name below, so its value stays off the command line.
    const key = env[1] ?? ''
    const input = McpEnvKey.safeParse(key).success ? readInput({ ...argument, name: key, value: env[2] ?? '' }, false) : null
    if (!input) return null
    if (!inputs.some((each) => each.key === key)) inputs.push(input)
  }
  const args = allWords(pkg.packageArguments)
  if (!args) return null
  const tagged = /[:@][^/]*$/.test(pkg.identifier) || !pkg.version ? pkg.identifier : `${pkg.identifier}:${pkg.version}`
  return {
    runtime: 'docker', package: pkg.identifier.replace(/[:@][^/]*$/, ''), inputs,
    transport: { type: 'stdio', command: 'docker', args: ['run', '-i', '--rm', ...options, ...inputs.flatMap((input) => ['-e', input.key]), tagged, ...args] }
  }
}

function fromPackage(raw: unknown, listing: McpListing | undefined): Runnable | null {
  const pkg = Package.safeParse(raw).data
  if (pkg?.transport.type !== 'stdio') return null
  const inputs = readInputs(pkg.environmentVariables, McpEnvKey)
  if (!inputs) return null
  for (const { key, description, plain = false, optional = false } of listing?.env ?? []) {
    if (!inputs.some((input) => input.key === key)) inputs.push({ key, description, secret: !plain, required: !optional, value: null, placeholder: null, prefix: null })
  }
  if (pkg.registryType === 'npm') return npm(pkg, inputs)
  if (pkg.registryType === 'pypi') return pypi(pkg, inputs)
  return pkg.registryType === 'oci' ? image(pkg, inputs) : null
}

// What McpTransport would refuse once saved, or the form, which holds one argument a line, would change.
function fits({ transport, inputs }: Runnable): boolean {
  const keys = inputs.map((input) => input.key)
  return transport.type === 'http'
    ? McpTransport.safeParse({ ...transport, headerKeys: keys }).success
    : transport.args.every((arg) => arg !== '' && arg === arg.trim() && !/[\r\n\0]/.test(arg)) && McpTransport.safeParse({ ...transport, cwd: null, envKeys: keys }).success
}

// The registry checks a name's first half: a GitHub account, or a domain read backwards. The
// repository an entry links to it does not check, so that is never shown as who published it.
function publisherOf(name: string): string {
  const namespace = name.slice(0, name.indexOf('/'))
  const github = /^io\.github\.(.+)$/i.exec(namespace)
  return github ? `github.com/${github[1]}` : namespace.split('.').reverse().join('.')
}

function suggestedName(name: string): string {
  const [namespace = '', last = ''] = name.split('/')
  const plain = (text: string) => text.replace(/(?:^|[-_.])(?:mcp|server)(?=$|[-_.])/gi, '').replace(/^[-_.]+/, '')
  // com.notion/mcp says nothing after the slash; its domain does.
  const owner = namespace.split('.').slice(1).filter((part) => !/^(?:mcp|www|github)$/i.test(part)).at(0) ?? ''
  return suggestedMcpName(plain(last)) ?? suggestedMcpName(owner) ?? suggestedMcpName(last) ?? 'mcp-server'
}

const webLink = (text: string | null | undefined) => (text && URL.canParse(text) && new URL(text).protocol === 'https:' ? text : null)

// null: withdrawn, unreadable, or nothing Antumi can run.
export function registryEntry(raw: unknown, listing?: McpListing): McpRegistryEntry | null {
  const parsed = Entry.safeParse(raw).data
  if (!parsed) return null
  const { server, _meta } = parsed
  if ((_meta?.[OFFICIAL_META]?.status ?? 'active') !== 'active') return null
  let runnable: Runnable | null = listing?.url ? { runtime: 'remote', package: null, transport: { type: 'http', url: listing.url }, inputs: [] } : null
  for (const remote of server.remotes) runnable ??= fromRemote(remote, listing)
  for (const pkg of server.packages) {
    if (runnable) break
    const found = fromPackage(pkg, listing)
    if (found && fits(found)) runnable = found
  }
  if (!runnable || !fits(runnable)) return null
  return {
    id: server.name,
    title: (listing?.title ?? (server.title?.trim() || server.name.slice(server.name.indexOf('/') + 1))).slice(0, 120),
    suggestedName: listing?.name ?? suggestedName(server.name),
    publisher: publisherOf(server.name),
    official: listing !== undefined,
    description: (server.description ?? '').trim().slice(0, 1000),
    descriptionZh: listing?.zh ?? null,
    version: server.version,
    link: webLink(server.websiteUrl) ?? webLink(server.repository?.url),
    category: listing?.category ?? null,
    ...runnable,
    inputs: runnable.inputs.map((input) => (listing?.required?.includes(input.key) ? { ...input, required: true } : input))
  }
}
