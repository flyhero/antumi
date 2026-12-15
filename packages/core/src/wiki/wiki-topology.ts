import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  WIKI_MAX_SOURCES_PER_PAGE,
  WIKI_OVERVIEW_PAGE_ID,
  deriveModulePageId,
  normalizeWikiRelPath,
  type WikiPageId
} from '@antumi/protocol'
import { discoverNativeRuleFiles } from '../native-rule-discovery'
import { suggestForProject, type ProjectConfigSuggestion } from '../project-config-suggest'
import { isCodeSourceFile, isNonTestCodeSourceFile, isTestSourceFile, isTrackableSourceFile, moduleDirOf } from './wiki-file-tracker'

export { isTestSourceFile }

export const WIKI_CLUSTER_DIR_THRESHOLD = 40
const MIN_PREFIX_CLUSTER_FILES = 4
const MAX_CLUSTERS_PER_DIR = 8

export type WikiModuleNode = {
  dir: string
  pageId: WikiPageId
  title: string
  parentId: string | null
  scopePaths: string[]
  files: string[]
}

export type OverviewPackageSummary = {
  name?: string
  description?: string
  subdirs?: string[]
}

export type OverviewScriptItem = {
  label: string
  command: string
  detail?: string
}

// Computes the logical parent folder in the module tree (e.g. packages/core/src/wiki -> packages/core).
export function parentModuleIdOf(moduleDir: string): string | null {
  const normalized = moduleDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized || normalized === 'root') return null
  const parts = normalized.split('/')
  if ((parts[0] === 'packages' || parts[0] === 'apps') && parts.length >= 3) {
    if (parts[2] === 'src' && parts.length >= 4) return `${parts[0]}/${parts[1]}`
    if (parts[2] === 'src') return `${parts[0]}/${parts[1]}`
  }
  if (parts.length <= 1) return null
  return parts.slice(0, -1).join('/')
}

// Buckets any repository file into its top-level package or directory for clean Monorepo overview summaries.
export function topPackageBucketOf(relPath: string): string {
  const normalized = relPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized || normalized === 'root') return 'root'
  const parts = normalized.split('/')
  if (parts.length <= 1) return 'root'
  if ((parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'services' || parts[0] === 'libs') && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`
  }
  return parts[0]!
}

function hyphenPrefixOf(relPath: string): string | null {
  const base = path.posix.basename(relPath)
  const stem = base.replace(/\.(?:test|spec)\.[^.]+$/, '').replace(/\.[^.]+$/, '')
  const dash = stem.indexOf('-')
  if (dash < 3) return null
  const prefix = stem.slice(0, dash).toLowerCase()
  return /^[a-z][a-z0-9]{2,20}$/.test(prefix) ? prefix : null
}

// Pure topology builder: preserves real directory hierarchy, excludes test files from module sources,
// and splits oversized flat directories (> 40 code files) by hyphen prefix so large modules aren't truncated.
export function buildModuleTopology(
  relFiles: readonly string[],
  maxModules: number
): WikiModuleNode[] {
  const grouped = new Map<string, string[]>()
  for (const raw of relFiles) {
    const rel = normalizeWikiRelPath(raw)
    if (!rel || !isNonTestCodeSourceFile(rel)) continue
    const dir = moduleDirOf(rel)
    const list = grouped.get(dir) ?? []
    if (!list.includes(rel)) list.push(rel)
    grouped.set(dir, list)
  }

  const nodes: WikiModuleNode[] = []
  const dirEntries = [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))

  for (const [dir, allFiles] of dirEntries) {
    if (nodes.length >= maxModules) break
    const sorted = [...allFiles].sort()
    if (sorted.length > WIKI_CLUSTER_DIR_THRESHOLD && dir !== 'root') {
      const byPrefix = new Map<string, string[]>()
      const unclustered: string[] = []
      for (const file of sorted) {
        const prefix = hyphenPrefixOf(file)
        if (!prefix) {
          unclustered.push(file)
          continue
        }
        const bucket = byPrefix.get(prefix) ?? []
        bucket.push(file)
        byPrefix.set(prefix, bucket)
      }
      const qualified = [...byPrefix.entries()]
        .filter(([, files]) => files.length >= MIN_PREFIX_CLUSTER_FILES)
        .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
        .slice(0, MAX_CLUSTERS_PER_DIR)

      if (qualified.length >= 2) {
        const clusteredSet = new Set<string>()
        for (const [prefix, clusterFiles] of qualified) {
          if (nodes.length >= maxModules) break
          for (const f of clusterFiles) clusteredSet.add(f)
          const subDir = `${dir}/${prefix}`
          const rawTitle = `${dir} · ${prefix}`
          nodes.push({
            dir: subDir,
            pageId: deriveModulePageId(subDir),
            title: rawTitle.length > 120 ? rawTitle.slice(0, 120) : rawTitle,
            parentId: dir,
            scopePaths: [`${dir}/${prefix}-*`],
            files: clusterFiles.slice(0, WIKI_MAX_SOURCES_PER_PAGE)
          })
        }
        const remainder = sorted.filter((f) => !clusteredSet.has(f))
        if (remainder.length > 0 && nodes.length < maxModules) {
          nodes.push({
            dir,
            pageId: deriveModulePageId(dir),
            title: dir.length > 120 ? dir.slice(0, 120) : dir,
            parentId: parentModuleIdOf(dir),
            scopePaths: [dir],
            files: remainder.slice(0, WIKI_MAX_SOURCES_PER_PAGE)
          })
        }
        continue
      }
    }

    nodes.push({
      dir,
      pageId: deriveModulePageId(dir),
      title: dir.length > 120 ? dir.slice(0, 120) : dir,
      parentId: parentModuleIdOf(dir),
      scopePaths: [dir],
      files: sorted.slice(0, WIKI_MAX_SOURCES_PER_PAGE)
    })
  }

  return nodes.slice(0, maxModules)
}

function readJsonObj(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function stringField(obj: Record<string, unknown> | null, key: string): string | null {
  if (!obj) return null
  const val = obj[key]
  return typeof val === 'string' && val.trim() ? val.trim() : null
}

function extractFirstProseParagraph(markdown: string): string | null {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let inFence = false
  const collected: string[] = []
  for (const raw of lines) {
    const line = raw.trim()
    if (/^```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (!line) {
      if (collected.length > 0) break
      continue
    }
    // Skip headings, badges, images, HTML tags, blockquotes, and tables.
    if (/^(?:#|>|!\[|\[\!\[|<|\||---|\*\*\*)/.test(line)) continue
    collected.push(line)
    if (collected.join(' ').length >= 180) break
  }
  const text = collected
    .join(' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return null
  return text.length > 220 ? `${text.slice(0, 219)}…` : text
}

const TECH_DEP_LABELS: ReadonlyArray<[string, string]> = [
  ['electron', 'Electron'],
  ['react', 'React'],
  ['react-native', 'React Native'],
  ['expo', 'Expo'],
  ['vue', 'Vue'],
  ['nuxt', 'Nuxt'],
  ['next', 'Next.js'],
  ['vite', 'Vite'],
  ['vitest', 'Vitest'],
  ['typescript', 'TypeScript'],
  ['zod', 'Zod'],
  ['express', 'Express'],
  ['fastify', 'Fastify'],
  ['prisma', 'Prisma'],
  ['tailwindcss', 'Tailwind CSS']
]

function detectTechFromPkg(pkg: Record<string, unknown> | null): string[] {
  if (!pkg) return []
  const deps = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const map = pkg[field]
    if (typeof map === 'object' && map !== null) {
      for (const key of Object.keys(map)) deps.add(key)
    }
  }
  const tags: string[] = []
  for (const [dep, label] of TECH_DEP_LABELS) {
    if (deps.has(dep) && !tags.includes(label)) tags.push(label)
  }
  const engines = pkg.engines
  if (typeof engines === 'object' && engines !== null && 'node' in engines && typeof engines.node === 'string') {
    tags.push(`Node ${engines.node}`)
  }
  return tags
}

function extractRootScripts(pkg: Record<string, unknown> | null, runner: string): OverviewScriptItem[] {
  if (!pkg || typeof pkg.scripts !== 'object' || pkg.scripts === null) return []
  const scripts = pkg.scripts as Record<string, unknown>
  const preferred: ReadonlyArray<[string, string]> = [
    ['dev', '本地开发'],
    ['typecheck', '类型检查'],
    ['test', '单元测试'],
    ['lint', '代码检查'],
    ['build', '构建打包'],
    ['start', '启动运行']
  ]
  const out: OverviewScriptItem[] = []
  for (const [key, label] of preferred) {
    const val = scripts[key]
    if (typeof val !== 'string' || !val.trim()) continue
    const trimmed = val.trim()
    out.push({
      label,
      command: `${runner} ${key}`,
      detail: trimmed.length > 72 ? `${trimmed.slice(0, 71)}…` : trimmed
    })
  }
  return out
}

function isRepoLocalDoc(rel: string): boolean {
  const trimmed = rel.trim()
  if (!trimmed || trimmed.startsWith('~') || trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) return false
  return !trimmed.includes('..')
}

export function renderOverviewMarkdown(params: {
  projectName: string
  suggestion: ProjectConfigSuggestion
  nativeRuleFiles: readonly string[]
  modules: readonly WikiModuleNode[]
  allFiles?: readonly string[]
  description?: string | null
  techSignals?: readonly string[]
  packageSummaries?: ReadonlyMap<string, OverviewPackageSummary>
  scripts?: readonly OverviewScriptItem[]
  docEntries?: readonly string[]
  topLevelDirs?: readonly string[]
}): { pageId: typeof WIKI_OVERVIEW_PAGE_ID; title: string; summary: string; body: string } {
  const stackParts = [...new Set([
    ...params.suggestion.from,
    ...(params.techSignals ?? [])
  ])].filter(Boolean)
  const stack = stackParts.length > 0 ? stackParts.join(' · ') : '通用代码仓库'

  const bucketStats = new Map<string, { source: number; test: number; subdirs: Set<string> }>()
  const fileList = params.allFiles && params.allFiles.length > 0
    ? params.allFiles
    : params.modules.flatMap((mod) => mod.files)

  let totalSource = 0
  let totalTest = 0
  for (const raw of fileList) {
    const rel = normalizeWikiRelPath(raw)
    if (!rel) continue
    const bucket = topPackageBucketOf(rel)
    const entry = bucketStats.get(bucket) ?? { source: 0, test: 0, subdirs: new Set<string>() }
    if (isTestSourceFile(rel)) {
      entry.test++
      totalTest++
    } else {
      entry.source++
      totalSource++
      // Capture key first-level source subdirectories (e.g. src/agents, src/wiki) for package positioning.
      const subRel = bucket !== 'root' && rel.startsWith(`${bucket}/`) ? rel.slice(bucket.length + 1) : ''
      const subParts = subRel.split('/')
      if (subParts[0] === 'src' && subParts.length >= 3 && subParts[1]) {
        entry.subdirs.add(`src/${subParts[1]}`)
      } else if (subParts.length >= 2 && subParts[0] && subParts[0] !== 'src') {
        entry.subdirs.add(subParts[0])
      }
    }
    bucketStats.set(bucket, entry)
  }

  const workspaceCount = [...bucketStats.keys()].filter((k) => /^(?:packages|apps|services|libs)\//.test(k)).length
  const scaleLine = workspaceCount >= 2
    ? `Monorepo（${workspaceCount} 个子包）· 共 ${totalSource} 个业务源码文件${totalTest > 0 ? ` + ${totalTest} 个测试文件` : ''}`
    : `${bucketStats.size} 个顶层源码目录 · 共 ${totalSource} 个业务源码文件${totalTest > 0 ? ` + ${totalTest} 个测试文件` : ''}`

  const groupRows = [...bucketStats.entries()]
    .sort((a, b) => (b[1].source + b[1].test) - (a[1].source + a[1].test) || a[0].localeCompare(b[0]))
    .slice(0, 14)
    .map(([dir, counts]) => {
      const meta = params.packageSummaries?.get(dir)
      const subList = (meta?.subdirs && meta.subdirs.length > 0 ? meta.subdirs : [...counts.subdirs].sort()).slice(0, 4)
      const roleParts: string[] = []
      if (meta?.name) roleParts.push(`\`${meta.name}\``)
      if (meta?.description) roleParts.push(meta.description)
      else if (subList.length > 0) roleParts.push(`主要子目录：${subList.map((s) => `\`${s}\``).join('、')}`)
      else if (dir === 'root') roleParts.push('根目录配置与脚本入口')
      else roleParts.push('核心模块目录')

      const countText = counts.test > 0
        ? `${counts.source} 源码 / ${counts.test} 测试`
        : `${counts.source} 源码`
      return `| \`${dir}\` | ${roleParts.join(' · ')} | ${countText} |`
    })

  const commandLines: string[] = []
  const seenCmd = new Set<string>()
  const pushCmd = (label: string, command: string, detail?: string) => {
    const key = command.trim()
    if (!key || seenCmd.has(key)) return
    seenCmd.add(key)
    const suffix = detail && detail !== key ? `（\`${detail}\`）` : ''
    commandLines.push(`- **${label}**：\`${key}\`${suffix}`)
  }
  if (params.suggestion.config.setup) pushCmd('安装准备', params.suggestion.config.setup)
  if (params.suggestion.config.check) pushCmd('标准校验', params.suggestion.config.check)
  for (const item of params.scripts ?? []) {
    pushCmd(item.label, item.command, item.detail)
  }
  if (commandLines.length === 0) {
    commandLines.push('- 暂未自动探测到构建或测试命令，可查看根目录配置文件。')
  }

  const localDocs = [...new Set([
    ...params.nativeRuleFiles.filter(isRepoLocalDoc),
    ...(params.docEntries ?? []).filter(isRepoLocalDoc)
  ])].slice(0, 10)

  const auxDirs = (params.topLevelDirs ?? []).filter((d) => !bucketStats.has(d))

  const body = [
    '## 项目定位与技术栈',
    '',
    ...(params.description ? [`- **项目定位**：${params.projectName} — ${params.description}`] : [`- **项目名称**：${params.projectName}`]),
    `- **技术栈**：${stack}`,
    `- **代码规模**：${scaleLine}`,
    ...(auxDirs.length > 0 ? [`- **其他顶层目录**：${auxDirs.map((d) => `\`${d}/\``).join('、')}`] : []),
    '',
    '## 核心包与目录拓扑',
    '',
    '| 包 / 目录 | 包名与核心定位 | 规模（业务 / 测试） |',
    '|---|---|---|',
    ...(groupRows.length > 0 ? groupRows : ['| `root` | 根目录源码 | — |']),
    '',
    '## 开发、构建与校验命令',
    '',
    ...commandLines,
    '',
    '## 架构文档与规范入口',
    '',
    ...(localDocs.length > 0
      ? localDocs.map((rel) => `- \`${rel}\``)
      : ['- 暂未发现项目内架构文档或规范入口（如 `README.md` / `AGENTS.md`）。'])
  ].join('\n')

  const shortDesc = params.description ? `（${params.description.slice(0, 48)}）` : ''
  const rawSummary = `${params.projectName}${shortDesc} 全局包拓扑、开发校验命令与规范入口`
  return {
    pageId: WIKI_OVERVIEW_PAGE_ID,
    title: '项目概览与开发命令',
    summary: rawSummary.length > 240 ? rawSummary.slice(0, 240) : rawSummary,
    body
  }
}

// 0-token project overview builder: reads real package metadata, workspace sub-packages, scripts,
// README/AGENTS intro, and local docs so both humans and agents understand the repo in 1 read.
export async function buildZeroTokenOverview(
  projectPath: string,
  modules: readonly WikiModuleNode[],
  allFiles?: readonly string[]
): Promise<{ pageId: typeof WIKI_OVERVIEW_PAGE_ID; title: string; summary: string; body: string }> {
  const root = path.resolve(projectPath)
  const [suggestion, nativeRules, rootPkgRaw, agentsRaw, readmeRaw, rootEntries] = await Promise.all([
    suggestForProject(root).catch((): ProjectConfigSuggestion => ({ config: {}, from: [] })),
    // Pass lookup: () => [] so overview generation never stats or reads user-home directories (~/.gemini, ~/.claude, etc.).
    discoverNativeRuleFiles([root], ['claude', 'codex', 'cursor', 'gemini', 'antigravity'], { lookup: () => [] }).catch(() => []),
    readFile(path.join(root, 'package.json'), 'utf8').catch(() => null),
    readFile(path.join(root, 'AGENTS.md'), 'utf8').catch(() => null),
    readFile(path.join(root, 'README.md'), 'utf8').catch(() => null),
    readdir(root, { withFileTypes: true }).catch(() => [])
  ])

  const rootPkg = readJsonObj(rootPkgRaw)
  const pkgName = stringField(rootPkg, 'name')
  const pkgDesc = stringField(rootPkg, 'description')
  const proseDesc = (agentsRaw ? extractFirstProseParagraph(agentsRaw) : null)
    ?? (readmeRaw ? extractFirstProseParagraph(readmeRaw) : null)
  const description = pkgDesc && proseDesc && proseDesc !== pkgDesc
    ? `${pkgDesc}（${proseDesc.slice(0, 120)}）`
    : (pkgDesc ?? proseDesc)

  const rootFileNames = new Set(rootEntries.filter((e) => e.isFile()).map((e) => e.name.toLowerCase()))
  const runner = suggestion.from.some((s) => /pnpm/i.test(s)) || rootFileNames.has('pnpm-lock.yaml') || rootFileNames.has('pnpm-workspace.yaml')
    ? 'pnpm'
    : suggestion.from.some((s) => /yarn/i.test(s)) || rootFileNames.has('yarn.lock')
    ? 'yarn'
    : suggestion.from.some((s) => /bun/i.test(s)) || rootFileNames.has('bun.lock') || rootFileNames.has('bun.lockb')
    ? 'bun'
    : 'npm run'
  const scripts = extractRootScripts(rootPkg, runner)

  const techSignals = new Set<string>(detectTechFromPkg(rootPkg))
  // Inspect each monorepo workspace package.json for its real name, description, and key frameworks.
  const bucketDirs = new Set<string>()
  for (const rel of allFiles && allFiles.length > 0 ? allFiles : modules.flatMap((m) => m.files)) {
    const b = topPackageBucketOf(rel)
    if (b !== 'root' && b.includes('/')) bucketDirs.add(b)
  }

  const packageSummaries = new Map<string, OverviewPackageSummary>()
  await Promise.all([...bucketDirs].slice(0, 20).map(async (dir) => {
    const subPkg = readJsonObj(await readFile(path.join(root, dir, 'package.json'), 'utf8').catch(() => null))
    if (!subPkg) return
    for (const tag of detectTechFromPkg(subPkg)) techSignals.add(tag)
    const subName = stringField(subPkg, 'name') ?? undefined
    const subDesc = stringField(subPkg, 'description') ?? undefined
    const subTags = detectTechFromPkg(subPkg).filter((t) => !t.startsWith('Node ') && t !== 'TypeScript' && t !== 'Vitest')
    const combinedDesc = subDesc ?? (subTags.length > 0 ? subTags.slice(0, 3).join(' + ') : undefined)
    packageSummaries.set(dir, {
      ...(subName ? { name: subName } : {}),
      ...(combinedDesc ? { description: combinedDesc } : {})
    })
  }))

  // Probe common repository-local documentation files without leaking user-global ~/. files.
  const docCandidates = ['AGENTS.md', 'CLAUDE.md', 'README.md', 'DESIGN.md', 'CONTRIBUTING.md', 'docs/ARCHITECTURE.md']
  const docEntries: string[] = []
  for (const rel of docCandidates) {
    const info = await stat(path.join(root, rel)).catch(() => null)
    if (info?.isFile()) docEntries.push(rel)
  }

  const nativeRel = [...new Set(
    nativeRules
      .filter((item) => item.scope === 'project')
      .map((item) => item.displayPath)
      .filter(isRepoLocalDoc)
  )]
  const notableAuxNames = new Set(['docs', 'scripts', 'templates', 'community', 'examples', 'deploy', 'infra'])
  const topLevelDirs = rootEntries
    .filter((e) => e.isDirectory() && notableAuxNames.has(e.name))
    .map((e) => e.name)
    .sort()

  const displayName = pkgName && pkgName !== 'root' ? pkgName : (path.basename(root) || 'Project')
  return renderOverviewMarkdown({
    projectName: displayName,
    suggestion,
    nativeRuleFiles: nativeRel,
    modules,
    allFiles,
    description,
    techSignals: [...techSignals].slice(0, 8),
    packageSummaries,
    scripts,
    docEntries,
    topLevelDirs
  })
}
