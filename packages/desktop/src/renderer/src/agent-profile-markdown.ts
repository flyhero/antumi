import {
  AGENT_KINDS,
  AgentKind,
  AgentProfileFields,
  DELEGATION_MODES,
  agentDescriptor,
  agentSupportsReadOnly,
  type DelegationMode,
  type SkillRef,
  type SkillRepo
} from '@antumi/protocol'

export const MAX_AGENT_PROFILE_MARKDOWN_BYTES = 128 * 1024

const NAME_LIMIT = 60
const DESCRIPTION_LIMIT = 2000
const INSTRUCTIONS_LIMIT = 20000
const LIST_LIMIT = 100
const FILENAME_LIMIT = 60

const WRITE_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'bash',
  'shell',
  'sh',
  'terminal',
  'exec',
  'run',
  'patch',
  'apply_patch',
  'create_file',
  'delete_file',
  'str_replace_editor',
  'write_file',
  'edit_file'
])

const CORE_WRITE_TOOLS = ['write', 'edit', 'bash'] as const

const YAML_NEEDS_QUOTES = /^[\s'"!&*?|>%@`,{}\[\]#:\\-]|\s$|:\s|:$|\s#|[\r\n\t\u2028\u2029]|^(?:true|false|yes|no|y|n|on|off|null|~|[+-]?\.(?:inf|nan)|0x[0-9a-f]+|0o[0-7]+|\d{4}-\d{2}-\d{2}(?:[T\s].*)?|[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?)$/i
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const FRONTMATTER_OPEN = /^---[ \t]*$/
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*$/
const BLOCK_SCALAR_HEADER = /^[|>](?:[+-]\d?|\d[+-]?)?$/

type FrontmatterValue = string | null | readonly string[] | Readonly<Record<string, boolean>>

export type AgentProfileMarkdownWarning =
  | { kind: 'truncated'; field: 'name' | 'description' | 'instructions' | 'skills' | 'mcpServers'; limit: number }
  | { kind: 'unmatched-skills'; names: readonly string[] }
  | { kind: 'unmatched-mcp'; names: readonly string[] }

export type ParseAgentProfileMarkdownOptions = {
  filename?: string | null
  installed: readonly AgentKind[]
  skillRepos?: readonly SkillRepo[]
  mcpServers?: readonly string[]
  defaultProviders?: Readonly<Partial<Record<AgentKind, string | null>>>
}

export type ParseAgentProfileMarkdownResult =
  | { ok: true; fields: AgentProfileFields; warnings: readonly AgentProfileMarkdownWarning[]; sourceName: string | null }
  | { ok: false; error: 'empty' | 'too-large' }

function truncateByGrapheme(value: string, limit: number): { text: string; truncated: boolean } {
  const clean = value.trim()
  if (clean.length <= limit) return { text: clean, truncated: false }
  const segments = new Intl.Segmenter().segment(clean.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'))
  let result = ''
  for (const { segment } of segments) {
    if (result.length + segment.length > limit) break
    result += segment
  }
  return { text: result.trimEnd(), truncated: true }
}

function stripYamlComment(raw: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? ''
    if (quote === '"') {
      if (ch === '\\' && i + 1 < raw.length) i++
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") i++
      else if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1] ?? ''))) {
      return raw.slice(0, i).trim()
    }
  }
  return raw.trim()
}

function unescapeDoubleQuotedYaml(inner: string): string {
  return inner.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(.))/g, (whole, hex2?: string, hex4?: string, esc?: string) => {
    if (hex2) return String.fromCharCode(parseInt(hex2, 16))
    if (hex4) return String.fromCharCode(parseInt(hex4, 16))
    switch (esc) {
      case 'n': return '\n'
      case 'r': return '\r'
      case 't': return '\t'
      case '0': return '\0'
      case '\\': return '\\'
      case '"': return '"'
      case "'": return "'"
      case '/': return '/'
      default: return whole
    }
  })
}

function unquoteYamlString(raw: string): string {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (typeof parsed === 'string') return parsed
    } catch {
      return unescapeDoubleQuotedYaml(value.slice(1, -1))
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

function parseYamlScalar(raw: string): string | null {
  const cleaned = stripYamlComment(raw)
  if (!cleaned) return null
  const quoted = (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"'))
    || (cleaned.length >= 2 && cleaned.startsWith("'") && cleaned.endsWith("'"))
  if (quoted) return unquoteYamlString(cleaned)
  if (/^(?:null|~)$/i.test(cleaned)) return null
  return cleaned
}

function parseInlineList(raw: string): string[] {
  const inner = raw.slice(1, -1).trim()
  if (!inner) return []
  const items: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? ''
    if (quote === '"') {
      if (ch === '\\' && i + 1 < inner.length) current += ch + (inner[++i] ?? '')
      else if (ch === '"') { current += ch; quote = null }
      else current += ch
      continue
    }
    if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") current += ch + (inner[++i] ?? '')
      else if (ch === "'") { current += ch; quote = null }
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === ',') {
      const item = parseYamlScalar(current)
      if (item) items.push(item)
      current = ''
    } else {
      current += ch
    }
  }
  const tail = parseYamlScalar(current)
  if (tail) items.push(tail)
  return items
}

function parseBooleanLiteral(raw: string): boolean | null {
  const lower = stripYamlComment(raw).toLowerCase()
  if (lower === 'true' || lower === 'yes') return true
  if (lower === 'false' || lower === 'no') return false
  return null
}

function parseMappingLine(trimmed: string): { key: string; rest: string } | null {
  const quotedDouble = /^"((?:\\.|[^"\\])+)"\s*:(?:\s*(.*))?$/.exec(trimmed)
  if (quotedDouble) return { key: unquoteYamlString(`"${quotedDouble[1] ?? ''}"`), rest: quotedDouble[2] ?? '' }
  const quotedSingle = /^'((?:''|[^'])+)'\s*:(?:\s*(.*))?$/.exec(trimmed)
  if (quotedSingle) return { key: unquoteYamlString(`'${quotedSingle[1] ?? ''}'`), rest: quotedSingle[2] ?? '' }
  const bare = /^([A-Za-z0-9_.*-]+)\s*:(?:\s*(.*))?$/.exec(trimmed)
  if (bare) return { key: bare[1] ?? '', rest: bare[2] ?? '' }
  return null
}

function foldBlockLines(lines: readonly string[]): string {
  const paragraphs: string[] = []
  let current: string[] = []
  for (const line of lines) {
    if (line.trim() === '') {
      if (current.length > 0) {
        paragraphs.push(current.join(' '))
        current = []
      }
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) paragraphs.push(current.join(' '))
  return paragraphs.join('\n\n').trim()
}

function indentOf(line: string): number {
  return line.match(/^(\s*)/)?.[1]?.length ?? 0
}

// Parses the subset of YAML frontmatter common to agent markdown definitions (Claude Code,
// OpenCode, Antumi exports): scalars, |/> blocks, inline/block lists, and boolean or nested maps.
function splitFrontmatter(text: string): { fields: Record<string, FrontmatterValue>; body: string } {
  const normalized = text.replace(/^\uFEFF/, '')
  const lines = normalized.split(/\r?\n/)
  if (!FRONTMATTER_OPEN.test(lines[0] ?? '')) return { fields: {}, body: normalized }
  // Only unindented delimiters close frontmatter, so `  ---` inside a block scalar stays data.
  const end = lines.findIndex((line, index) => index > 0 && FRONTMATTER_CLOSE.test(line))
  if (end < 0) return { fields: {}, body: normalized }

  const fields: Record<string, FrontmatterValue> = {}
  for (let i = 1; i < end; i++) {
    const line = lines[i] ?? ''
    const match = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(line)
    if (!match) continue
    const key = (match[1] ?? '').toLowerCase()
    const rawValue = stripYamlComment(match[2] ?? '')

    if (BLOCK_SCALAR_HEADER.test(rawValue)) {
      const folded = rawValue.startsWith('>')
      const blockLines: string[] = []
      while (i + 1 < end) {
        const next = lines[i + 1] ?? ''
        if (next.trim() !== '' && !/^\s/.test(next)) break
        blockLines.push(next)
        i++
      }
      const indents = blockLines.filter((entry) => entry.trim() !== '').map(indentOf)
      const trimIndent = indents.length > 0 ? Math.min(...indents) : 0
      const stripped = blockLines.map((entry) => (entry.trim() === '' ? '' : entry.slice(trimIndent)))
      fields[key] = folded ? foldBlockLines(stripped) : stripped.join('\n').trim()
      continue
    }

    if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      fields[key] = parseInlineList(rawValue)
      continue
    }

    if (rawValue === '') {
      const listItems: string[] = []
      const boolMap: Record<string, boolean> = {}
      const objectKeys: string[] = []
      let mode: 'list' | 'map' | null = null
      let baseIndent: number | null = null

      while (i + 1 < end) {
        const next = lines[i + 1] ?? ''
        const trimmed = next.trim()
        if (trimmed === '' || trimmed.startsWith('#')) {
          i++
          continue
        }
        const indent = indentOf(next)
        const listMatch = /^-(?:\s+(.*))?$/.exec(trimmed)

        if (mode === null) {
          if (listMatch) {
            mode = 'list'
            baseIndent = indent
          } else if (indent > 0 && parseMappingLine(trimmed)) {
            mode = 'map'
            baseIndent = indent
          } else {
            break
          }
        }

        if (baseIndent === null || indent < baseIndent) break

        if (mode === 'list') {
          if (indent === baseIndent) {
            if (!listMatch) break
            const item = parseYamlScalar(listMatch[1] ?? '')
            if (item) listItems.push(item)
          }
          // Deeper lines belong to a nested object/list inside the sequence item; skip them.
          i++
          continue
        }

        // mode === 'map': only top-level entries at baseIndent belong to this mapping; deeper lines
        // (such as Claude Code inline mcpServers.{name}.args) are skipped instead of being misread.
        if (indent === baseIndent) {
          const entry = parseMappingLine(trimmed)
          if (!entry) break
          const valueText = stripYamlComment(entry.rest)
          const flag = valueText ? parseBooleanLiteral(valueText) : null
          if (flag !== null) {
            boolMap[entry.key.toLowerCase()] = flag
          } else if (entry.key) {
            objectKeys.push(entry.key)
          }
        }
        i++
      }

      if (mode === 'list') fields[key] = listItems
      else if (mode === 'map') {
        if (Object.keys(boolMap).length > 0 && objectKeys.length === 0) fields[key] = boolMap
        else if (objectKeys.length > 0) fields[key] = [...objectKeys, ...Object.entries(boolMap).filter(([, enabled]) => enabled).map(([name]) => name)]
        else fields[key] = null
      } else {
        fields[key] = null
      }
      continue
    }

    fields[key] = parseYamlScalar(rawValue)
  }

  return { fields, body: lines.slice(end + 1).join('\n') }
}

function isStringList(value: FrontmatterValue | undefined): value is readonly string[] {
  return Array.isArray(value)
}

function isBoolMap(value: FrontmatterValue | undefined): value is Readonly<Record<string, boolean>> {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringField(fields: Readonly<Record<string, FrontmatterValue>>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = fields[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function listField(fields: Readonly<Record<string, FrontmatterValue>>, ...keys: string[]): readonly string[] | null {
  for (const key of keys) {
    if (!(key in fields)) continue
    const value = fields[key]
    if (value === null) return null
    if (isStringList(value)) return value
    if (isBoolMap(value)) {
      return Object.entries(value).filter(([, enabled]) => enabled).map(([name]) => name)
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) return []
      return trimmed.split(',').map((item) => parseYamlScalar(item)).filter((item): item is string => Boolean(item))
    }
  }
  return null
}

function extractHeadingName(body: string): string | null {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    // CommonMark ATX closing hashes must be preceded by whitespace, preserving `# C#` / `# F#`.
    const heading = /^#\s+(.+?)(?:\s+#+)?$/.exec(trimmed)
    return heading?.[1]?.trim() || null
  }
  return null
}

function filenameBase(filename: string | null | undefined): string | null {
  if (!filename) return null
  const base = filename.trim().split(/[\\/]/).at(-1) ?? ''
  const stripped = base.replace(/\.(?:md|markdown)$/i, '').trim()
  return stripped || null
}

function toolBaseName(raw: string): string {
  return raw.replace(/\(.*$/, '').trim().toLowerCase()
}

function parseCapability(fields: Readonly<Record<string, FrontmatterValue>>): 'readOnly' | 'develop' {
  const explicit = stringField(fields, 'capability')?.toLowerCase()
  if (explicit === 'develop' || explicit === 'readwrite' || explicit === 'read-write' || explicit === 'read_write' || explicit === 'write') return 'develop'
  if (explicit === 'readonly' || explicit === 'read-only' || explicit === 'read_only') return 'readOnly'

  const tools = fields.tools
  if (isBoolMap(tools)) {
    const entries = Object.entries(tools)
    if (entries.some(([name, enabled]) => enabled && WRITE_TOOLS.has(toolBaseName(name)))) return 'develop'
    if (tools['*'] === true && !CORE_WRITE_TOOLS.every((name) => tools[name] === false)) return 'develop'
    return 'readOnly'
  }

  const allowedList = listField(fields, 'tools')
  if (allowedList && allowedList.length > 0) {
    // Only unconditional bans (e.g. `Bash`, not `Bash(rm:*)`) cancel a write tool's allowance.
    const disallowed = new Set(
      (listField(fields, 'disallowedtools', 'disallowed_tools') ?? [])
        .filter((item) => !item.includes('('))
        .map((item) => item.trim().toLowerCase())
    )
    const allowsWrite = allowedList.some((tool) => {
      const base = toolBaseName(tool)
      return !disallowed.has(base) && WRITE_TOOLS.has(base)
    })
    return allowsWrite ? 'develop' : 'readOnly'
  }

  return 'readOnly'
}

function parseDelegationMode(raw: string | null): DelegationMode | null {
  if (!raw) return null
  const normalized = raw.trim().toLowerCase().replace(/[-_]/g, '')
  return DELEGATION_MODES.find((mode) => mode.toLowerCase() === normalized) ?? null
}

function resolveSkills(names: readonly string[], repos: readonly SkillRepo[]): { refs: SkillRef[]; unmatched: string[] } {
  const refs: SkillRef[] = []
  const seen = new Set<string>()
  const unmatched: string[] = []
  for (const raw of names) {
    const name = raw.trim()
    if (!name) continue
    const slash = name.indexOf('/')
    let matched: SkillRef | null = null
    if (slash > 0) {
      const repoId = name.slice(0, slash)
      const skillName = name.slice(slash + 1)
      const repo = repos.find((each) => each.id === repoId)
      if (repo?.skills.some((skill) => skill.problem === null && skill.name === skillName)) {
        matched = { repo: repo.id, skill: skillName }
      }
    } else {
      for (const repo of repos) {
        if (repo.skills.some((skill) => skill.problem === null && skill.name === name)) {
          matched = { repo: repo.id, skill: name }
          break
        }
      }
    }
    if (!matched) {
      unmatched.push(name)
      continue
    }
    const key = `${matched.repo}/${matched.skill}`
    if (!seen.has(key)) {
      seen.add(key)
      refs.push(matched)
    }
  }
  return { refs, unmatched }
}

function resolveMcpServers(names: readonly string[], available: readonly string[]): { servers: string[]; unmatched: string[] } {
  const known = new Set(available)
  const servers: string[] = []
  const seen = new Set<string>()
  const unmatched: string[] = []
  for (const raw of names) {
    const name = raw.trim()
    if (!name) continue
    if (!known.has(name)) {
      unmatched.push(name)
      continue
    }
    if (!seen.has(name)) {
      seen.add(name)
      servers.push(name)
    }
  }
  return { servers, unmatched }
}

export function parseAgentProfileMarkdown(text: string, options: ParseAgentProfileMarkdownOptions): ParseAgentProfileMarkdownResult {
  if (new TextEncoder().encode(text).byteLength > MAX_AGENT_PROFILE_MARKDOWN_BYTES) {
    return { ok: false, error: 'too-large' }
  }
  const clean = text.replace(/^\uFEFF/, '')
  if (!clean.trim()) return { ok: false, error: 'empty' }

  const { fields: frontmatter, body } = splitFrontmatter(clean)
  if (Object.keys(frontmatter).length === 0 && !body.trim()) return { ok: false, error: 'empty' }

  const warnings: AgentProfileMarkdownWarning[] = []
  const fileName = filenameBase(options.filename)

  const rawName = stringField(frontmatter, 'name', 'title') ?? extractHeadingName(body) ?? fileName ?? ''
  const nameResult = truncateByGrapheme(rawName, NAME_LIMIT)
  if (nameResult.truncated) warnings.push({ kind: 'truncated', field: 'name', limit: NAME_LIMIT })

  const rawDescription = stringField(frontmatter, 'description', 'summary') ?? ''
  const descriptionResult = truncateByGrapheme(rawDescription, DESCRIPTION_LIMIT)
  if (descriptionResult.truncated) warnings.push({ kind: 'truncated', field: 'description', limit: DESCRIPTION_LIMIT })

  const rawInstructions = body.trim() || stringField(frontmatter, 'instructions', 'prompt', 'systemprompt', 'system_prompt') || ''
  const instructionsResult = truncateByGrapheme(rawInstructions, INSTRUCTIONS_LIMIT)
  if (instructionsResult.truncated) warnings.push({ kind: 'truncated', field: 'instructions', limit: INSTRUCTIONS_LIMIT })

  const capability = parseCapability(frontmatter)

  const rawAudience = stringField(frontmatter, 'audience')?.toLowerCase()
  const requestedAudience = rawAudience === 'channels' || rawAudience === 'both' ? rawAudience : 'user'

  const rawAgent = stringField(frontmatter, 'agent', 'engine')?.toLowerCase()
  const parsedAgent = rawAgent ? AgentKind.safeParse(rawAgent) : null
  const requestedAgent = parsedAgent?.success ? parsedAgent.data : null
  const supportsRole = (kind: AgentKind) =>
    (requestedAudience === 'user' || Boolean(agentDescriptor(kind).capabilities.lockdown))
    && (requestedAudience === 'channels' || capability !== 'readOnly' || agentSupportsReadOnly(kind))

  const agent: AgentKind = requestedAgent && (options.installed.length === 0 || options.installed.includes(requestedAgent)) && supportsRole(requestedAgent)
    ? requestedAgent
    : options.installed.find(supportsRole)
      ?? options.installed.find((kind) => capability !== 'readOnly' || agentSupportsReadOnly(kind))
      ?? options.installed[0]
      ?? AGENT_KINDS[0]

  const audience = requestedAudience !== 'user' && agentDescriptor(agent).capabilities.lockdown ? requestedAudience : 'user'
  const modelProvider = options.defaultProviders?.[agent] ?? null

  // Keep model/effort only when targeting the same engine without a local third-party provider
  // override: a model id from another account or catalog would conflict with the provider's list.
  const rawModel = stringField(frontmatter, 'model')
  const model = requestedAgent === agent && modelProvider === null && rawModel && rawModel.toLowerCase() !== 'inherit'
    ? truncateByGrapheme(rawModel, 200).text || null
    : null
  const rawEffort = stringField(frontmatter, 'effort')
  const effort = requestedAgent === agent && modelProvider === null && rawEffort
    ? truncateByGrapheme(rawEffort, 200).text || null
    : null

  const parsedDelegation = parseDelegationMode(stringField(frontmatter, 'delegationmode', 'delegation_mode'))
  const delegationMode = capability === 'develop' && parsedDelegation && parsedDelegation in agentDescriptor(agent).modes
    ? parsedDelegation
    : null

  const skillList = listField(frontmatter, 'skills')
  let skills: SkillRef[] | null = null
  if (skillList !== null) {
    const resolved = resolveSkills(skillList, options.skillRepos ?? [])
    if (resolved.refs.length > LIST_LIMIT) warnings.push({ kind: 'truncated', field: 'skills', limit: LIST_LIMIT })
    skills = resolved.refs.slice(0, LIST_LIMIT)
    if (resolved.unmatched.length > 0) warnings.push({ kind: 'unmatched-skills', names: resolved.unmatched })
  }

  const mcpList = listField(frontmatter, 'mcpservers', 'mcp_servers')
  let mcpServers: string[] | null = null
  if (mcpList !== null) {
    const resolved = resolveMcpServers(mcpList, options.mcpServers ?? [])
    if (resolved.servers.length > LIST_LIMIT) warnings.push({ kind: 'truncated', field: 'mcpServers', limit: LIST_LIMIT })
    mcpServers = resolved.servers.slice(0, LIST_LIMIT)
    if (resolved.unmatched.length > 0) warnings.push({ kind: 'unmatched-mcp', names: resolved.unmatched })
  }

  const fields: AgentProfileFields = {
    name: nameResult.text,
    description: descriptionResult.text,
    instructions: instructionsResult.text,
    agent,
    model,
    effort,
    modelProvider,
    capability,
    delegationMode,
    skills,
    mcpServers,
    callableProfiles: [],
    callableSquads: [],
    audience
  }

  return { ok: true, fields, warnings, sourceName: options.filename?.trim() || null }
}

function quoteYaml(value: string): string {
  return JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

function formatYamlScalar(key: string, value: string): string {
  const normalized = value.replace(/\r\n?/g, '\n')
  if (normalized.includes('\n')) {
    const indented = normalized.split('\n').map((line) => (line ? `  ${line}` : '')).join('\n')
    return `${key}: |\n${indented}`
  }
  return YAML_NEEDS_QUOTES.test(normalized) ? `${key}: ${quoteYaml(normalized)}` : `${key}: ${normalized}`
}

function formatYamlList(key: string, items: readonly string[]): string {
  if (items.length === 0) return `${key}: []`
  return `${key}:\n${items.map((item) => `  - ${YAML_NEEDS_QUOTES.test(item) ? quoteYaml(item) : item}`).join('\n')}`
}

// Exports an agent profile as portable Markdown with YAML frontmatter. Machine-local bindings
// (modelProvider id, callable profile/squad UUIDs, channel connections) are intentionally omitted.
export function formatAgentProfileMarkdown(profile: Pick<
  AgentProfileFields,
  'name' | 'description' | 'instructions' | 'agent' | 'model' | 'effort' | 'capability' | 'delegationMode' | 'skills' | 'mcpServers' | 'audience'
>): string {
  const lines: string[] = ['---']
  const name = profile.name.trim()
  if (name) lines.push(formatYamlScalar('name', name))
  const description = (profile.description ?? '').trim()
  if (description) lines.push(formatYamlScalar('description', description))
  lines.push(formatYamlScalar('agent', profile.agent))
  const model = profile.model?.trim()
  if (model) lines.push(formatYamlScalar('model', model))
  const effort = profile.effort?.trim()
  if (effort) lines.push(formatYamlScalar('effort', effort))
  lines.push(formatYamlScalar('capability', profile.capability ?? 'readOnly'))
  if (profile.capability === 'develop' && profile.delegationMode) {
    lines.push(formatYamlScalar('delegationMode', profile.delegationMode))
  }
  if (profile.audience && profile.audience !== 'user') {
    lines.push(formatYamlScalar('audience', profile.audience))
  }
  if (profile.skills != null) {
    lines.push(formatYamlList('skills', profile.skills.map((ref) => `${ref.repo}/${ref.skill}`)))
  }
  if (profile.mcpServers != null) {
    lines.push(formatYamlList('mcpServers', profile.mcpServers))
  }
  lines.push('---')
  const instructions = (profile.instructions ?? '').trim()
  return instructions ? `${lines.join('\n')}\n\n${instructions}\n` : `${lines.join('\n')}\n`
}

export function agentProfileMarkdownFilename(name: string): string {
  const raw = name
    .normalize('NFC')
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  const trimmed = truncateByGrapheme(raw, FILENAME_LIMIT).text.replace(/-+$/g, '')
  if (!trimmed) return 'agent.md'
  return `${WINDOWS_RESERVED_NAME.test(trimmed) ? `${trimmed}-agent` : trimmed}.md`
}
