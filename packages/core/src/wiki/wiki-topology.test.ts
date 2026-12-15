import { describe, expect, it } from 'vitest'
import { WIKI_OVERVIEW_PAGE_ID } from '@antumi/protocol'
import { buildModuleTopology, isTestSourceFile, parentModuleIdOf, renderOverviewMarkdown, topPackageBucketOf } from './wiki-topology'

describe('wiki-topology', () => {
  it('computes logical parent directories cleanly for monorepo and nested folders', () => {
    expect(parentModuleIdOf('root')).toBeNull()
    expect(parentModuleIdOf('src')).toBeNull()
    expect(parentModuleIdOf('src/auth')).toBe('src')
    expect(parentModuleIdOf('packages/core/src')).toBe('packages/core')
    expect(parentModuleIdOf('packages/core/src/wiki')).toBe('packages/core')
    expect(parentModuleIdOf('apps/server/src/routes')).toBe('apps/server')
  })

  it('splits oversized flat directories (> 40 code files) by hyphen prefix into child nodes', () => {
    const files: string[] = [
      // 45 files under packages/core/src with clear hyphen-prefix clusters
      ...Array.from({ length: 12 }, (_, i) => `packages/core/src/conversation-part${i}.ts`),
      ...Array.from({ length: 10 }, (_, i) => `packages/core/src/agent-part${i}.ts`),
      ...Array.from({ length: 8 }, (_, i) => `packages/core/src/task-part${i}.ts`),
      ...Array.from({ length: 15 }, (_, i) => `packages/core/src/misc${i}.ts`),
      // Normal small module
      'packages/core/src/wiki/wiki-service.ts',
      // Non-source doc that should be ignored
      'docs/architecture.md'
    ]

    const nodes = buildModuleTopology(files, 30)
    const byDir = new Map(nodes.map((node) => [node.dir, node]))

    expect(byDir.has('packages/core/src/conversation')).toBe(true)
    expect(byDir.get('packages/core/src/conversation')?.parentId).toBe('packages/core/src')
    expect(byDir.get('packages/core/src/conversation')?.scopePaths).toEqual(['packages/core/src/conversation-*'])
    expect(byDir.get('packages/core/src/conversation')?.files).toHaveLength(12)

    expect(byDir.has('packages/core/src/agent')).toBe(true)
    expect(byDir.get('packages/core/src/agent')?.parentId).toBe('packages/core/src')

    expect(byDir.has('packages/core/src/task')).toBe(true)
    expect(byDir.has('packages/core/src')).toBe(true)
    expect(byDir.get('packages/core/src')?.files).toHaveLength(15)
    expect(byDir.get('packages/core/src/wiki')?.parentId).toBe('packages/core')
    expect(nodes.some((n) => n.dir.includes('docs'))).toBe(false)
  })

  it('renders a 0-token project overview markdown reusing detected stack, commands, and native rules', () => {
    const modules = buildModuleTopology([
      'packages/core/src/wiki/wiki-service.ts',
      'packages/desktop/src/main.ts'
    ], 20)
    const overview = renderOverviewMarkdown({
      projectName: 'antumi',
      suggestion: {
        config: { setup: 'pnpm install', check: 'pnpm typecheck && pnpm test' },
        from: ['package.json', 'pnpm-workspace.yaml']
      },
      nativeRuleFiles: ['AGENTS.md'],
      modules
    })

    expect(overview.pageId).toBe(WIKI_OVERVIEW_PAGE_ID)
    expect(overview.body).toContain('antumi')
    expect(overview.body).toContain('pnpm install')
    expect(overview.body).toContain('pnpm typecheck && pnpm test')
    expect(overview.body).toContain('AGENTS.md')
    expect(overview.body).toContain('packages/core')
    expect(overview.body).toContain('packages/desktop')
  })

  it('aggregates monorepo packages cleanly into single per-package source/test rows without duplicate parent buckets', () => {
    expect(topPackageBucketOf('packages/core/src/agents/index.ts')).toBe('packages/core')
    expect(topPackageBucketOf('packages/core/package.json')).toBe('packages/core')
    expect(topPackageBucketOf('scripts/verify.mjs')).toBe('scripts')
    expect(topPackageBucketOf('package.json')).toBe('root')
    expect(isTestSourceFile('packages/core/src/agents/lockdown.test.ts')).toBe(true)
    expect(isTestSourceFile('packages/core/src/agents/index.ts')).toBe(false)

    const allFiles = [
      'packages/core/src/agents/index.ts',
      'packages/core/src/agents/lockdown.test.ts',
      'packages/core/src/wiki/wiki-service.ts',
      'packages/core/package.json',
      'packages/desktop/src/main/index.ts',
      'scripts/verify.mjs'
    ]
    const modules = buildModuleTopology(allFiles, 20)
    // Test files are excluded from module skeleton sources so editing tests never triggers staleness.
    expect(modules.flatMap((m) => m.files)).not.toContain('packages/core/src/agents/lockdown.test.ts')

    const overview = renderOverviewMarkdown({
      projectName: 'antumi',
      description: 'Task-first multi-agent manager',
      techSignals: ['TypeScript', 'Electron', 'React'],
      suggestion: { config: { setup: 'pnpm install', check: 'pnpm typecheck && pnpm test' }, from: ['pnpm'] },
      nativeRuleFiles: ['AGENTS.md', '~/.gemini/GEMINI.md'],
      docEntries: ['README.md', 'docs/ARCHITECTURE.md'],
      packageSummaries: new Map([
        ['packages/core', { name: '@antumi/core', description: '纯 Node 核心服务' }]
      ]),
      scripts: [{ label: '本地开发', command: 'pnpm dev', detail: 'pnpm --filter @antumi/desktop dev' }],
      modules,
      allFiles
    })

    expect(overview.body).toContain('## 项目定位与技术栈')
    expect(overview.body).toContain('Task-first multi-agent manager')
    expect(overview.body).toContain('| `packages/core` | `@antumi/core` · 纯 Node 核心服务 | 3 源码 / 1 测试 |')
    expect(overview.body).toContain('| `packages/desktop` | 主要子目录：`src/main` | 1 源码 |')
    expect(overview.body).toContain('| `scripts` | 核心模块目录 | 1 源码 |')
    expect(overview.body).toContain('`pnpm dev`')
    expect(overview.body).toContain('`AGENTS.md`')
    expect(overview.body).toContain('`docs/ARCHITECTURE.md`')
    expect(overview.body).not.toContain('~/.gemini/GEMINI.md')
    expect(overview.body).not.toContain('| `packages/core/src` |')
    expect(overview.body).not.toContain('| `packages` |')
  })
})
