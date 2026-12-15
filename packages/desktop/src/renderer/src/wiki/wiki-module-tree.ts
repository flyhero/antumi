import type { WikiIndexEntry } from '@antumi/protocol'

export const ROOT_GROUP_KEY = '__root__'

export type WikiModuleTreeLabels = {
  rootGroup: string
  packageEntry: string
  srcRoot: string
}

export type WikiModuleNodeKind = 'folder' | 'package' | 'src-root' | 'cluster' | 'dir' | 'root'

export type WikiModuleTreeNode = {
  key: string
  folderLabel: string
  isLocalizedFolder?: boolean
  entry: WikiIndexEntry | null
  nodeKind: WikiModuleNodeKind
  displayTitle: string
  displayPath: string | null
  // Full normalized scope path for tooltips and reader breadcrumbs (e.g. "packages/core/src/agents/" or "packages/core/src/agent-*").
  fullScopePath: string | null
  isPackageEntry: boolean
  isCluster: boolean
  depth: number
  count: number
  children: WikiModuleTreeNode[]
}

const WORKSPACE_PREFIXES = new Set(['packages', 'apps', 'services', 'libs'])

function cleanSlashes(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

// Preserves trailing `-*` file-prefix cluster markers (e.g. "packages/core/src/agent-*") so file clusters
// stay visually distinguishable from real subdirectories ("packages/core/src/agents/").
export function canonicalModuleScopeOf(entry: WikiIndexEntry): { scope: string | null; isCluster: boolean } {
  const rawScope = entry.scopePaths?.[0] ? cleanSlashes(entry.scopePaths[0]) : ''
  if (rawScope) {
    const isCluster = rawScope.endsWith('-*') || rawScope.endsWith('/*')
    return { scope: rawScope, isCluster }
  }
  const firstSource = entry.sources[0] ? cleanSlashes(entry.sources[0]) : ''
  if (firstSource) {
    const slash = firstSource.lastIndexOf('/')
    return { scope: slash > 0 ? firstSource.slice(0, slash) : 'root', isCluster: false }
  }
  const parent = entry.parentId ? cleanSlashes(entry.parentId) : ''
  if (parent) return { scope: parent, isCluster: false }
  if (entry.pageId === 'modules/root') return { scope: 'root', isCluster: false }
  const m = /^modules\/(packages|apps|services|libs)-([a-z0-9]+)/.exec(entry.pageId)
  if (m) return { scope: `${m[1]}/${m[2]}`, isCluster: false }
  return { scope: null, isCluster: false }
}

// Derives the semantic kind of any module entry for consistent badges in the tree and reader breadcrumb.
export function moduleNodeKindOf(entry: WikiIndexEntry): Exclude<WikiModuleNodeKind, 'folder'> {
  const { scope, isCluster } = canonicalModuleScopeOf(entry)
  if (!scope || scope === 'root') return 'root'
  if (isCluster) return 'cluster'
  const parts = scope.split('/').filter(Boolean)
  if (parts.length >= 2 && WORKSPACE_PREFIXES.has(parts[0]!)) {
    const rest = parts.slice(2)
    if (rest.length === 0 || entry.pageId === `modules/${parts[0]}-${parts[1]}`) return 'package'
    if (rest.length === 1 && rest[0] === 'src') return 'src-root'
  }
  if (parts.length === 1 && parts[0] === 'src') return 'src-root'
  return 'dir'
}

// Formats a crisp repository breadcrumb for the page reader header (e.g. "packages/core / src / agents/").
export function formatModuleBreadcrumb(entry: WikiIndexEntry): string | null {
  const { scope, isCluster } = canonicalModuleScopeOf(entry)
  if (!scope || scope === 'root') return scope === 'root' ? 'root' : null
  const parts = scope.split('/').filter(Boolean)
  if (parts.length >= 2 && WORKSPACE_PREFIXES.has(parts[0]!)) {
    const head = `${parts[0]}/${parts[1]}`
    const tail = parts.slice(2)
    if (tail.length === 0) return `${head}/`
    const suffix = isCluster ? '' : '/'
    return `${head} / ${tail.join(' / ')}${suffix}`
  }
  return isCluster ? scope : `${scope}/`
}

type TreeStep = {
  segment: string
  // Relative path within the top-level group (e.g. "src", "src/main", "scripts/build", "docs/guide").
  relToGroup: string
  // Full repository-relative path without trailing slash (e.g. "packages/desktop/src/main").
  fullPath: string
}

type ParsedModulePath = {
  groupKey: string
  groupLabel: string
  isRootGroup: boolean
  nodeKind: Exclude<WikiModuleNodeKind, 'folder'>
  isPackageEntry: boolean
  isCluster: boolean
  // Real filesystem hierarchy steps inside the top-level group (including `src` so package root
  // `packages/core` and `packages/core/src/*` stay visually distinct; single-child virtual folders
  // compact automatically like VS Code Compact Folders).
  treeSteps: TreeStep[]
  // Always-explicit path relative to the top-level group when rendered at depth 1.
  displayPath: string | null
  fullScopePath: string | null
}

function buildPlainSteps(basePrefix: string | null, segments: string[]): TreeStep[] {
  const steps: TreeStep[] = []
  const acc: string[] = []
  for (const seg of segments) {
    acc.push(seg)
    const relToGroup = acc.join('/')
    steps.push({
      segment: seg,
      relToGroup,
      fullPath: basePrefix ? `${basePrefix}/${relToGroup}` : relToGroup
    })
  }
  return steps
}

function parseModulePath(entry: WikiIndexEntry, labels: WikiModuleTreeLabels): ParsedModulePath {
  const { scope, isCluster } = canonicalModuleScopeOf(entry)
  if (!scope || scope === 'root') {
    return {
      groupKey: ROOT_GROUP_KEY,
      groupLabel: labels.rootGroup,
      isRootGroup: true,
      nodeKind: 'root',
      isPackageEntry: false,
      isCluster: false,
      treeSteps: [],
      displayPath: scope === 'root' ? 'root' : null,
      fullScopePath: scope
    }
  }

  const parts = scope.split('/').filter(Boolean)
  if (parts.length >= 2 && WORKSPACE_PREFIXES.has(parts[0]!)) {
    const groupKey = `${parts[0]}/${parts[1]}`
    const rest = parts.slice(2)
    if (rest.length === 0 || entry.pageId === `modules/${parts[0]}-${parts[1]}`) {
      return {
        groupKey,
        groupLabel: groupKey,
        isRootGroup: false,
        nodeKind: 'package',
        isPackageEntry: true,
        isCluster: false,
        treeSteps: [],
        displayPath: labels.packageEntry,
        fullScopePath: `${groupKey}/`
      }
    }
    const isSrcRoot = !isCluster && rest.length === 1 && rest[0] === 'src'
    const relJoined = rest.join('/')
    const displayPath = isCluster ? relJoined : `${relJoined}/`
    return {
      groupKey,
      groupLabel: groupKey,
      isRootGroup: false,
      nodeKind: isCluster ? 'cluster' : isSrcRoot ? 'src-root' : 'dir',
      isPackageEntry: false,
      isCluster,
      treeSteps: buildPlainSteps(groupKey, rest),
      displayPath,
      fullScopePath: isCluster ? scope : `${scope}/`
    }
  }

  if (parts[0] === 'src') {
    if (parts.length === 1 && !isCluster) {
      return {
        groupKey: 'src',
        groupLabel: 'src',
        isRootGroup: false,
        nodeKind: 'src-root',
        isPackageEntry: false,
        isCluster: false,
        treeSteps: [],
        displayPath: labels.srcRoot,
        fullScopePath: 'src/'
      }
    }
    const rest = parts.slice(1)
    const relJoined = rest.join('/')
    return {
      groupKey: 'src',
      groupLabel: 'src',
      isRootGroup: false,
      nodeKind: isCluster ? 'cluster' : 'dir',
      isPackageEntry: false,
      isCluster,
      treeSteps: buildPlainSteps('src', rest),
      displayPath: isCluster ? `src/${relJoined}` : `src/${relJoined}/`,
      fullScopePath: isCluster ? scope : `${scope}/`
    }
  }

  return {
    groupKey: ROOT_GROUP_KEY,
    groupLabel: labels.rootGroup,
    isRootGroup: true,
    nodeKind: isCluster ? 'cluster' : 'dir',
    isPackageEntry: false,
    isCluster,
    treeSteps: buildPlainSteps(null, parts),
    displayPath: isCluster ? scope : `${scope}/`,
    fullScopePath: isCluster ? scope : `${scope}/`
  }
}

function shortEntryTitle(entry: WikiIndexEntry, parsed: ParsedModulePath): string {
  const raw = entry.title.trim()

  // Strip `<dir> · <cluster>` prefix first (e.g. "packages/core/src/agents · claude" -> "claude").
  const dotIdx = raw.indexOf(' · ')
  if (dotIdx > 0) {
    const prefix = raw.slice(0, dotIdx).trim()
    const cluster = raw.slice(dotIdx + 3).trim()
    if (prefix.includes('/') && cluster) return cluster
  }

  if (!parsed.isRootGroup) {
    if (parsed.isPackageEntry) {
      const stripped = raw.startsWith(parsed.groupKey)
        ? raw.slice(parsed.groupKey.length).replace(/^[\s:：·\-/]+/, '').trim()
        : raw
      return stripped || parsed.groupKey
    }
    if (raw.startsWith(`${parsed.groupKey}/src/`)) {
      const tail = raw.slice(parsed.groupKey.length + 5)
      if (!tail.includes(' ') && tail.includes('/')) {
        return tail.split('/').pop() || tail
      }
      return tail
    }
    if (raw.startsWith(`${parsed.groupKey}/`)) {
      const tail = raw.slice(parsed.groupKey.length + 1)
      if (!tail.includes(' ') && tail.includes('/')) {
        return tail.split('/').pop() || tail
      }
      return tail
    }
    if (raw.startsWith(`${parsed.groupKey} · `)) {
      return raw.slice(parsed.groupKey.length + 3)
    }
  }

  if (raw.includes('/') && !/\s/.test(raw)) {
    const parts = raw.split('/').filter(Boolean)
    if (parts.length >= 2) {
      const last = parts[parts.length - 1]!
      return last === 'src' ? `${parts[parts.length - 2]}/src` : last
    }
  }
  return raw
}

type MutableBranch = {
  key: string
  segment: string
  relToGroup: string
  fullPath: string
  entry: WikiIndexEntry | null
  parsed: ParsedModulePath | null
  // Extra entries that collide on the exact same path (rare legacy duplicates) stay visible as sibling leaves.
  extras: Array<{ entry: WikiIndexEntry; parsed: ParsedModulePath }>
  children: Map<string, MutableBranch>
}

function countSubtree(node: WikiModuleTreeNode): number {
  let total = node.entry ? 1 : 0
  for (const child of node.children) total += child.count
  return total
}

function sortNodes(nodes: WikiModuleTreeNode[]): void {
  nodes.sort((a, b) => {
    // Package entry and src-root first, then populated pages (file clusters before folders), then virtual folders.
    if (a.isPackageEntry !== b.isPackageEntry) return a.isPackageEntry ? -1 : 1
    const aIsSrcRoot = a.nodeKind === 'src-root'
    const bIsSrcRoot = b.nodeKind === 'src-root'
    if (aIsSrcRoot !== bIsSrcRoot) return aIsSrcRoot ? -1 : 1
    const aIsVirtual = a.entry === null
    const bIsVirtual = b.entry === null
    if (aIsVirtual !== bIsVirtual) return aIsVirtual ? 1 : -1
    if (a.isCluster !== b.isCluster) return a.isCluster ? -1 : 1
    return a.displayTitle.localeCompare(b.displayTitle)
  })
}

function relativeToParent(fullScopePath: string | null, parentFullScopePath: string | null, fallback: string | null): string | null {
  if (!fullScopePath || !parentFullScopePath) return fallback
  const base = parentFullScopePath.replace(/\/+$/, '')
  if (!base) return fallback
  if (fullScopePath.startsWith(`${base}/`)) {
    const rel = fullScopePath.slice(base.length + 1)
    if (rel) return rel
  }
  return fallback
}

// Recomputes exact depths, relative labels for nested nodes (keeping narrow sidebars crisp without losing hierarchy),
// and subtree counts after single-child virtual folders have been compacted.
function finalizeNode(node: WikiModuleTreeNode, depth: number, parentFullScopePath: string | null): void {
  node.depth = depth
  if (depth >= 2 && parentFullScopePath) {
    if (!node.entry) {
      const relFolder = relativeToParent(node.fullScopePath, parentFullScopePath, node.folderLabel)
      if (relFolder) {
        node.folderLabel = relFolder
        node.displayTitle = relFolder
      }
    } else if (!node.isPackageEntry) {
      node.displayPath = relativeToParent(node.fullScopePath, parentFullScopePath, node.displayPath)
    }
  }
  for (const child of node.children) {
    finalizeNode(child, depth + 1, node.fullScopePath)
  }
  node.count = countSubtree(node)
}

function materializeBranch(branch: MutableBranch): WikiModuleTreeNode[] {
  const childNodes: WikiModuleTreeNode[] = []
  for (const child of branch.children.values()) {
    childNodes.push(...materializeBranch(child))
  }
  sortNodes(childNodes)

  // Compact single-child virtual folders (no entry of their own, only 1 child) like VS Code Compact Folders
  // so single items never sit inside empty wrappers, while preserving multi-child levels (e.g. `src/` or `src/main/`).
  if (!branch.entry && branch.extras.length === 0) {
    if (childNodes.length === 0) return []
    if (childNodes.length === 1) return childNodes
    const folderDisplay = `${branch.relToGroup}/`
    const virtualNode: WikiModuleTreeNode = {
      key: branch.key,
      folderLabel: folderDisplay,
      entry: null,
      nodeKind: 'folder',
      displayTitle: folderDisplay,
      displayPath: null,
      fullScopePath: `${branch.fullPath}/`,
      isPackageEntry: false,
      isCluster: false,
      depth: 1,
      count: 0,
      children: childNodes
    }
    return [virtualNode]
  }

  const out: WikiModuleTreeNode[] = []
  if (branch.entry && branch.parsed) {
    const node: WikiModuleTreeNode = {
      key: branch.entry.pageId,
      folderLabel: branch.segment,
      entry: branch.entry,
      nodeKind: branch.parsed.nodeKind,
      displayTitle: shortEntryTitle(branch.entry, branch.parsed),
      displayPath: branch.parsed.displayPath,
      fullScopePath: branch.parsed.fullScopePath,
      isPackageEntry: branch.parsed.isPackageEntry,
      isCluster: branch.parsed.isCluster,
      depth: 1,
      count: 0,
      children: childNodes
    }
    out.push(node)
  }
  for (const extra of branch.extras) {
    out.push({
      key: extra.entry.pageId,
      folderLabel: extra.entry.title,
      entry: extra.entry,
      nodeKind: extra.parsed.nodeKind,
      displayTitle: shortEntryTitle(extra.entry, extra.parsed),
      displayPath: extra.parsed.displayPath,
      fullScopePath: extra.parsed.fullScopePath,
      isPackageEntry: extra.parsed.isPackageEntry,
      isCluster: extra.parsed.isCluster,
      depth: 1,
      count: 1,
      children: []
    })
  }
  return out
}

// Builds a real multi-level module hierarchy grouped by top-level workspace package (or "Root & top-level"):
// - Package root entries (`packages/core`) stay cleanly at depth 1 above `src/`.
// - `src/` is preserved as a real directory level whenever it has >= 2 children or its own `src` page,
//   and compacts automatically when it only wraps a single child (VS Code Compact Folders style).
// - File-prefix clusters (`agent-*`, `claude-*`) and real subdirectories (`agents/`, `wiki/`) carry distinct `nodeKind`s
//   and nest accurately under their true parent directory.
export function buildWikiModuleTree(
  entries: readonly WikiIndexEntry[],
  labels: WikiModuleTreeLabels
): WikiModuleTreeNode[] {
  type GroupBucket = {
    key: string
    label: string
    isRootGroup: boolean
    directEntries: Array<{ entry: WikiIndexEntry; parsed: ParsedModulePath }>
    rootChildren: Map<string, MutableBranch>
  }

  const groups = new Map<string, GroupBucket>()
  for (const entry of entries) {
    const parsed = parseModulePath(entry, labels)
    let group = groups.get(parsed.groupKey)
    if (!group) {
      group = {
        key: parsed.groupKey,
        label: parsed.groupLabel,
        isRootGroup: parsed.isRootGroup,
        directEntries: [],
        rootChildren: new Map()
      }
      groups.set(parsed.groupKey, group)
    }

    if (parsed.treeSteps.length === 0) {
      group.directEntries.push({ entry, parsed })
      continue
    }

    let cursor = group.rootChildren
    let branch: MutableBranch | null = null
    for (const step of parsed.treeSteps) {
      // Key by fullPath so `src/agent-*` never merges with `src/agents` or a non-src folder of the same name.
      const mapKey = step.fullPath
      let existing = cursor.get(mapKey)
      if (!existing) {
        existing = {
          key: step.fullPath,
          segment: step.segment,
          relToGroup: step.relToGroup,
          fullPath: step.fullPath,
          entry: null,
          parsed: null,
          extras: [],
          children: new Map()
        }
        cursor.set(mapKey, existing)
      }
      branch = existing
      cursor = existing.children
    }
    if (branch) {
      if (!branch.entry) {
        branch.entry = entry
        branch.parsed = parsed
      } else {
        branch.extras.push({ entry, parsed })
      }
    }
  }

  const topNodes: WikiModuleTreeNode[] = []
  for (const group of groups.values()) {
    const children: WikiModuleTreeNode[] = []
    for (const { entry, parsed } of group.directEntries) {
      children.push({
        key: entry.pageId,
        folderLabel: entry.title,
        entry,
        nodeKind: parsed.nodeKind,
        displayTitle: shortEntryTitle(entry, parsed),
        displayPath: parsed.displayPath,
        fullScopePath: parsed.fullScopePath,
        isPackageEntry: parsed.isPackageEntry,
        isCluster: parsed.isCluster,
        depth: 1,
        count: 1,
        children: []
      })
    }
    for (const branch of group.rootChildren.values()) {
      children.push(...materializeBranch(branch))
    }
    sortNodes(children)
    const topNode: WikiModuleTreeNode = {
      key: group.key,
      folderLabel: group.label,
      isLocalizedFolder: group.isRootGroup,
      entry: null,
      nodeKind: 'folder',
      displayTitle: group.label,
      displayPath: null,
      fullScopePath: group.isRootGroup ? null : `${group.key}/`,
      isPackageEntry: false,
      isCluster: false,
      depth: 0,
      count: 0,
      children
    }
    for (const child of topNode.children) {
      finalizeNode(child, 1, null)
    }
    topNode.count = countSubtree(topNode)
    topNodes.push(topNode)
  }

  topNodes.sort((a, b) => {
    if (Boolean(a.isLocalizedFolder) !== Boolean(b.isLocalizedFolder)) return a.isLocalizedFolder ? 1 : -1
    return a.key.localeCompare(b.key)
  })
  return topNodes
}
