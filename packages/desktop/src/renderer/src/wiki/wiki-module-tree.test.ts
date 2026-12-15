import { describe, expect, it } from 'vitest'
import type { WikiIndexEntry } from '@antumi/protocol'
import { buildWikiModuleTree, formatModuleBreadcrumb, moduleNodeKindOf } from './wiki-module-tree'

const LABELS = {
  rootGroup: '根目录与顶层',
  packageEntry: '包入口',
  srcRoot: '源码根'
}

function makeModule(overrides: Partial<WikiIndexEntry> & Pick<WikiIndexEntry, 'pageId' | 'title'>): WikiIndexEntry {
  return {
    repoKey: 'repo',
    category: 'modules',
    section: 'modules',
    summary: '模块摘要',
    sources: [],
    lastVerifiedCommit: 'abc1234',
    density: 'compact',
    status: 'fresh',
    freshness: 'fresh',
    charCount: 400,
    readCount: 0,
    lastReadAt: null,
    updatedAt: 1700000000000,
    changedSources: [],
    unverifiedSources: [],
    deletedSources: [],
    ...overrides
  }
}

describe('buildWikiModuleTree', () => {
  it('separates package root from src/ children, distinguishes file clusters from subdirs, and nests deeper child clusters', () => {
    const entries: WikiIndexEntry[] = [
      makeModule({
        pageId: 'modules/packages-core',
        title: 'packages/core 核心运行时包',
        scopePaths: ['packages/core'],
        sources: ['packages/core/package.json']
      }),
      makeModule({
        pageId: 'modules/packages-core-src-agent',
        title: 'Agent 运行时支撑层',
        scopePaths: ['packages/core/src/agent-*'],
        sources: ['packages/core/src/agent-accounts.ts']
      }),
      makeModule({
        pageId: 'modules/packages-core-src-agents',
        title: 'packages/core/src/agents',
        scopePaths: ['packages/core/src/agents'],
        sources: ['packages/core/src/agents/index.ts']
      }),
      makeModule({
        pageId: 'modules/packages-core-src-agents-claude',
        title: 'packages/core/src/agents · claude',
        scopePaths: ['packages/core/src/agents/claude-*'],
        sources: ['packages/core/src/agents/claude-adapter.ts']
      }),
      makeModule({
        pageId: 'modules/packages-core-src-agents-codex',
        title: 'packages/core/src/agents · codex',
        scopePaths: ['packages/core/src/agents/codex-*'],
        sources: ['packages/core/src/agents/codex-adapter.ts']
      }),
      makeModule({
        pageId: 'modules/packages-core-src-wiki',
        title: 'packages/core/src/wiki：项目 Wiki 内核',
        scopePaths: ['packages/core/src/wiki'],
        sources: ['packages/core/src/wiki/wiki-service.ts']
      }),
      makeModule({
        pageId: 'modules/root',
        title: 'root',
        scopePaths: ['root'],
        sources: ['package.json']
      })
    ]

    const tree = buildWikiModuleTree(entries, LABELS)
    expect(tree.map((g) => g.key)).toEqual(['packages/core', '__root__'])

    const core = tree[0]!
    expect(core.count).toBe(6)
    // Depth 1 inside packages/core: package entry (`核心运行时包`) + real `src/` virtual folder holding all src/* modules.
    expect(core.children.map((n) => ({ title: n.displayTitle, kind: n.nodeKind, depth: n.depth }))).toEqual([
      { title: '核心运行时包', kind: 'package', depth: 1 },
      { title: 'src/', kind: 'folder', depth: 1 }
    ])

    const pkgEntry = core.children[0]!
    expect(pkgEntry.displayPath).toBe('包入口')

    const srcFolder = core.children[1]!
    expect(srcFolder.fullScopePath).toBe('packages/core/src/')
    expect(srcFolder.count).toBe(5)
    expect(srcFolder.children.map((n) => ({
      title: n.displayTitle,
      kind: n.nodeKind,
      path: n.displayPath,
      depth: n.depth
    }))).toEqual([
      { title: 'Agent 运行时支撑层', kind: 'cluster', path: 'agent-*', depth: 2 },
      { title: 'agents', kind: 'dir', path: 'agents/', depth: 2 },
      { title: 'wiki：项目 Wiki 内核', kind: 'dir', path: 'wiki/', depth: 2 }
    ])

    const agentsDir = srcFolder.children[1]!
    expect(agentsDir.count).toBe(3)
    // Cluster titles strip redundant `<dir> · ` prefix cleanly.
    expect(agentsDir.children.map((c) => ({
      title: c.displayTitle,
      kind: c.nodeKind,
      path: c.displayPath,
      full: c.fullScopePath,
      depth: c.depth
    }))).toEqual([
      { title: 'claude', kind: 'cluster', path: 'claude-*', full: 'packages/core/src/agents/claude-*', depth: 3 },
      { title: 'codex', kind: 'cluster', path: 'codex-*', full: 'packages/core/src/agents/codex-*', depth: 3 }
    ])
  })

  it('nests src/* children directly under a populated src-root page instead of placing them as siblings', () => {
    const entries: WikiIndexEntry[] = [
      makeModule({
        pageId: 'modules/packages-core-src',
        title: 'packages/core/src',
        scopePaths: ['packages/core/src'],
        sources: ['packages/core/src/main.ts']
      }),
      makeModule({
        pageId: 'modules/packages-core-src-bridge',
        title: 'packages/core/src · bridge',
        scopePaths: ['packages/core/src/bridge-*'],
        sources: ['packages/core/src/bridge-host.ts']
      }),
      makeModule({
        pageId: 'modules/packages-core-src-plan-usage',
        title: 'packages/core/src/plan-usage',
        scopePaths: ['packages/core/src/plan-usage'],
        sources: ['packages/core/src/plan-usage/index.ts']
      })
    ]

    const tree = buildWikiModuleTree(entries, LABELS)
    const core = tree[0]!
    expect(core.children).toHaveLength(1)
    const srcRoot = core.children[0]!
    expect(srcRoot.nodeKind).toBe('src-root')
    expect(srcRoot.displayPath).toBe('src/')
    expect(srcRoot.count).toBe(3)
    expect(srcRoot.children.map((c) => ({ title: c.displayTitle, kind: c.nodeKind, path: c.displayPath, depth: c.depth }))).toEqual([
      { title: 'bridge', kind: 'cluster', path: 'bridge-*', depth: 2 },
      { title: 'plan-usage', kind: 'dir', path: 'plan-usage/', depth: 2 }
    ])
  })

  it('compacts single-child virtual folders (VS Code style) while preserving multi-child src and non-src folders', () => {
    const entries: WikiIndexEntry[] = [
      makeModule({
        pageId: 'modules/packages-desktop-src-renderer',
        title: 'packages/desktop/src/renderer',
        scopePaths: ['packages/desktop/src/renderer'],
        sources: ['packages/desktop/src/renderer/index.html']
      }),
      makeModule({
        pageId: 'modules/packages-mobile-src-main-app',
        title: 'packages/mobile/src/main · app',
        scopePaths: ['packages/mobile/src/main/app-*'],
        sources: ['packages/mobile/src/main/app-init.ts']
      }),
      makeModule({
        pageId: 'modules/packages-mobile-src-main-desktop',
        title: 'packages/mobile/src/main · desktop',
        scopePaths: ['packages/mobile/src/main/desktop-*'],
        sources: ['packages/mobile/src/main/desktop-init.ts']
      }),
      makeModule({
        pageId: 'modules/packages-scripts-pack',
        title: 'packages/scripts/tools/pack',
        scopePaths: ['packages/scripts/tools/pack'],
        sources: ['packages/scripts/tools/pack/index.mjs']
      }),
      makeModule({
        pageId: 'modules/packages-scripts-sign',
        title: 'packages/scripts/tools/sign',
        scopePaths: ['packages/scripts/tools/sign'],
        sources: ['packages/scripts/tools/sign/index.mjs']
      })
    ]

    const tree = buildWikiModuleTree(entries, LABELS)
    // 1. Single-child `src` inside packages/desktop compacts so `renderer` sits cleanly at depth 1 with `src/renderer/`.
    const desktop = tree.find((g) => g.key === 'packages/desktop')!
    expect(desktop.children).toHaveLength(1)
    expect(desktop.children[0]!.displayTitle).toBe('renderer')
    expect(desktop.children[0]!.displayPath).toBe('src/renderer/')
    expect(desktop.children[0]!.depth).toBe(1)

    // 2. Single-child `src` -> multi-child `main` compacts to `src/main/` virtual folder (no extra empty wrapper).
    const mobile = tree.find((g) => g.key === 'packages/mobile')!
    expect(mobile.children).toHaveLength(1)
    const srcMain = mobile.children[0]!
    expect(srcMain.entry).toBeNull()
    expect(srcMain.folderLabel).toBe('src/main/')
    expect(srcMain.fullScopePath).toBe('packages/mobile/src/main/')
    expect(srcMain.children.map((c) => ({ title: c.displayTitle, path: c.displayPath, depth: c.depth }))).toEqual([
      { title: 'app', path: 'app-*', depth: 2 },
      { title: 'desktop', path: 'desktop-*', depth: 2 }
    ])

    // 3. Non-src multi-child folder `tools/` never falsely prepends `src/`.
    const scriptsPkg = tree.find((g) => g.key === 'packages/scripts')!
    const toolsFolder = scriptsPkg.children[0]!
    expect(toolsFolder.folderLabel).toBe('tools/')
    expect(toolsFolder.fullScopePath).toBe('packages/scripts/tools/')
    expect(toolsFolder.children.map((c) => c.displayPath)).toEqual(['pack/', 'sign/'])
  })

  it('formats crisp reader breadcrumbs and classifies node kinds accurately', () => {
    const clusterEntry = makeModule({
      pageId: 'modules/packages-core-src-agent',
      title: 'Agent 运行时支撑层',
      scopePaths: ['packages/core/src/agent-*']
    })
    const dirEntry = makeModule({
      pageId: 'modules/packages-core-src-agents',
      title: 'packages/core/src/agents',
      scopePaths: ['packages/core/src/agents']
    })
    const srcRootEntry = makeModule({
      pageId: 'modules/packages-protocol-src',
      title: '协议层 Wiki 与自动化契约',
      scopePaths: ['packages/protocol/src']
    })
    const pkgEntry = makeModule({
      pageId: 'modules/packages-core',
      title: 'packages/core 核心运行时包',
      scopePaths: ['packages/core']
    })

    expect(formatModuleBreadcrumb(clusterEntry)).toBe('packages/core / src / agent-*')
    expect(formatModuleBreadcrumb(dirEntry)).toBe('packages/core / src / agents/')
    expect(moduleNodeKindOf(clusterEntry)).toBe('cluster')
    expect(moduleNodeKindOf(dirEntry)).toBe('dir')
    expect(moduleNodeKindOf(srcRootEntry)).toBe('src-root')
    expect(moduleNodeKindOf(pkgEntry)).toBe('package')
  })

  it('keeps a single-package src root page grouped inside src alongside src/* children', () => {
    const entries: WikiIndexEntry[] = [
      makeModule({
        pageId: 'modules/src',
        title: '应用入口层',
        scopePaths: ['src'],
        sources: ['src/main.ts']
      }),
      makeModule({
        pageId: 'modules/src-api',
        title: 'src/api',
        scopePaths: ['src/api'],
        sources: ['src/api/routes.ts']
      }),
      makeModule({
        pageId: 'modules/root',
        title: 'root',
        scopePaths: ['root'],
        sources: ['package.json']
      })
    ]

    const tree = buildWikiModuleTree(entries, LABELS)
    expect(tree.map((g) => g.key)).toEqual(['src', '__root__'])
    const srcGroup = tree[0]!
    expect(srcGroup.count).toBe(2)
    expect(srcGroup.children.map((n) => ({ id: n.entry?.pageId, kind: n.nodeKind, path: n.displayPath }))).toEqual([
      { id: 'modules/src', kind: 'src-root', path: '源码根' },
      { id: 'modules/src-api', kind: 'dir', path: 'src/api/' }
    ])
    expect(moduleNodeKindOf(entries[0]!)).toBe('src-root')
  })
})
