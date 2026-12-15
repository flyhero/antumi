import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Conversation, WIKI_OVERVIEW_PAGE_ID, type Conversation as ConversationType, type WikiModelChoice } from '@antumi/protocol'
import { buildHandoff } from '../conversation-handoff'
import { ProjectWikiService, diffOutputHasStructuralChange } from './wiki-service'
import { parseWikiModelReply } from './wiki-maintainer'
import { ProjectWikiStore } from './wiki-store'

function makeConversation(repoPath: string, overrides: Partial<ConversationType> = {}): ConversationType {
  return Conversation.parse({
    id: '11111111-1111-4111-8111-111111111111',
    title: '测试会话',
    titleLocked: false,
    managedWorkspace: false,
    agent: 'claude',
    workspacePath: repoPath,
    projectPaths: [repoPath],
    sessionId: null,
    starting: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  })
}

function validModelJson(title = '核心模块', secret = ''): string {
  return JSON.stringify({
    title,
    summary: '负责核心流程和边界',
    sections: [
      { heading: '## 1. 职责与边界', content: `只处理核心业务，不碰外围逻辑。${secret}` },
      { heading: '## 2. 关键文件表', content: '| 相对路径 | 职责 |\n|---|---|\n| src/auth/index.ts | 核心入口 |' },
      { heading: '## 3. 核心流程与状态流转', content: '1. 校验输入\n2. 写入状态' },
      { heading: '## 4. 隐性约束与踩坑记录', content: '修改接口时同步更新协议校验。' }
    ]
  })
}

describe('ProjectWikiService end-to-end', () => {
  let tmpDir: string
  let wikiRoot: string
  let repoDir: string
  let store: ProjectWikiStore

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'antumi-wiki-test-'))
    wikiRoot = path.join(tmpDir, 'wikis')
    repoDir = path.join(tmpDir, 'repo')
    await mkdir(path.join(repoDir, 'src', 'auth'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'auth', 'index.ts'), 'export function login() { return true }\n', 'utf8')
    store = new ProjectWikiStore(wikiRoot)
  })

  afterEach(async () => {
    store.close()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('keeps zero disk/prompt overhead while globally disabled', async () => {
    const svc = new ProjectWikiService(store, {
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => []
    })
    const conv = makeConversation(repoDir)
    expect(svc.isEnabled()).toBe(false)
    expect(await svc.startNoteFor(conv)).toBeNull()
    expect((await svc.scopeForConversation(conv)).access).toBe('none')
    // Independent wiki.sqlite must not even exist on disk while disabled.
    expect(existsSync(path.join(wikiRoot, 'wiki.sqlite'))).toBe(false)
    svc.close()
  })

  it('builds a 0-token skeleton, enforces multi-agent access matrix, and flags real-time git staleness', async () => {
    let modelCalls = 0
    let currentHead = 'aaa1111'
    let changedFiles: string[] = []
    const svc = new ProjectWikiService(store, {
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      runModel: async () => {
        modelCalls++
        return { text: validModelJson(), model: 'gpt-5-mini' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => currentHead,
      gitChangedFiles: async () => changedFiles
    })
    svc.setEnabled(true)

    const proj = await svc.setProject({ projectPath: repoDir, enabled: true })
    expect(proj.enabled).toBe(true)
    expect(modelCalls).toBe(0) // Cold-start skeleton uses 0 tokens.

    const idx = await svc.index({ projectPath: repoDir })
    expect(idx.entries.some((e) => e.pageId === WIKI_OVERVIEW_PAGE_ID && e.status === 'fresh' && e.section === 'overview')).toBe(true)
    expect(idx.entries.some((e) => e.pageId === 'modules/src-auth' && e.status === 'empty' && e.section === 'modules')).toBe(true)

    // Access matrix: ordinary dev -> propose; sub-delegation / squad / group chat / read-only -> read; helper -> none.
    expect((await svc.scopeForConversation(makeConversation(repoDir))).access).toBe('propose')
    expect((await svc.scopeForConversation(makeConversation(repoDir, { agentCallId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }))).access).toBe('read')
    expect((await svc.scopeForConversation(makeConversation(repoDir, { squadRunId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }))).access).toBe('read')
    expect((await svc.scopeForConversation(makeConversation(repoDir, { discussionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }))).access).toBe('read')
    expect((await svc.scopeForConversation(makeConversation(repoDir, { workspaceReadOnly: true }))).access).toBe('read')
    expect((await svc.scopeForConversation(makeConversation(repoDir, { helperOf: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }))).access).toBe('none')

    // Cold start immediately builds a 0-token Project Overview page so both read-only and propose sessions
    // get the compact MAP.md pointer right away without a 0-page deadlock.
    const roNote = await svc.startNoteFor(makeConversation(repoDir, { workspaceReadOnly: true }))
    expect(roNote).toContain('MAP.md')
    expect(roNote).not.toContain('wiki_note')
    const devNote = await svc.startNoteFor(makeConversation(repoDir))
    expect(devNote).toContain('MAP.md')
    expect(devNote).toContain('wiki_note')
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '登录与会话鉴权',
      sources: ['src/auth/index.ts'],
      markdown: '## 1. 职责与边界\n\n处理登录。\n\n## 2. 关键文件表\n\n| src/auth/index.ts | 入口 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    })
    const note = await svc.startNoteFor(makeConversation(repoDir))
    expect(note).toContain('MAP.md')
    expect(note).toContain('wiki_index')

    // Simulate a newer git commit touching src/auth/index.ts -> immediate stale warning on read.
    currentHead = 'bbb2222'
    changedFiles = ['src/auth/index.ts']
    const staleRead = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: true })
    expect(staleRead.page.status).toBe('stale')
    expect(staleRead.staleWarning).toContain('src/auth/index.ts')
    const afterRead = (await svc.index({ projectPath: repoDir })).entries.find((entry) => entry.pageId === 'modules/src-auth')
    expect(afterRead?.readCount).toBe(1)
    expect(afterRead?.lastReadAt).toEqual(expect.any(Number))

    // If all linked source files are deleted from disk, agent read is refused as archived.
    await unlink(path.join(repoDir, 'src', 'auth', 'index.ts'))
    await expect(svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: true })).rejects.toThrow(/已作废/)
    svc.close()
  })

  it('writes compact MAP.md with only populated pages and keeps L0 startNote fixed across restarts and resumed stages', async () => {
    await mkdir(path.join(repoDir, 'src', 'billing'))
    await writeFile(path.join(repoDir, 'src', 'billing', 'index.ts'), 'export function charge() { return 1 }\n', 'utf8')
    await writeFile(path.join(repoDir, 'src', 'auth', 'legacy.ts'), 'export const legacy = true\n', 'utf8')
    const svc = new ProjectWikiService(store, {
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => []
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true })
    const markdown = '## 1. 职责与边界\n\n处理登录。\n\n## 2. 关键文件表\n\n| 相对路径 | 职责 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    await svc.savePageManual({ projectPath: repoDir, pageId: 'modules/src-auth', title: '认证模块', summary: '登录与会话鉴权', sources: ['src/auth/index.ts'], markdown })
    await svc.savePageManual({ projectPath: repoDir, pageId: 'decisions/session-design', title: '会话设计', summary: '为什么用会话', sources: ['src/auth/legacy.ts'], markdown })
    await svc.savePageManual({ projectPath: repoDir, pageId: 'modules/src-billing', title: '计费模块', summary: '旧计费', sources: ['src/billing/index.ts'], markdown })
    await unlink(path.join(repoDir, 'src', 'billing', 'index.ts'))
    await expect(svc.readPage({ projectPath: repoDir, pageId: 'modules/src-billing', recordRead: true })).rejects.toThrow(/已作废/)

    // MAP.md lists only populated non-archived pages (compact <= 60 lines), while L0 start note stays fixed.
    const repoKey = (await svc.canonicalRepo(repoDir)).repoKey
    const mapText = await readFile(path.join(store.repoDir(repoKey), 'MAP.md'), 'utf8')
    expect(mapText).toContain('decisions/session-design.md')
    expect(mapText).toContain('modules/src-auth.md')
    expect(mapText).not.toContain('modules/src-billing.md')

    const conv = makeConversation(repoDir)
    const stage1Note = await svc.prepareStartNote(conv, 'stage-1', { tool: (name) => `mcp__antumi__${name}` })
    expect(stage1Note).toContain('MAP.md')
    expect(stage1Note).toContain('mcp__antumi__wiki_read')
    expect(stage1Note).not.toContain('已整理页面：')

    // Reopen fresh service instance: givenStartNote recovers from SQLite, and resumedStageId inherits verbatim.
    svc.close()
    store.close()
    const store2 = new ProjectWikiStore(wikiRoot)
    const svc2 = new ProjectWikiService(store2, {
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => []
    })
    svc2.setEnabled(true)
    try {
      expect(svc2.givenStartNote(conv.id, 'stage-1')).toBe(stage1Note)
      const stage2Note = await svc2.prepareStartNote(conv, 'stage-2', { resumedStageId: 'stage-1' })
      expect(stage2Note).toBe(stage1Note)
    } finally {
      svc2.close()
      store2.close()
    }
  })

  it('respects user-chosen model override, draft vs auto-fact policy, secret rejection, and external taint isolation', async () => {
    const seenChoices: WikiModelChoice[] = []
    let nextReply = validModelJson('认证模块')
    let tainted = false
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      runModel: async (choice) => {
        seenChoices.push(choice)
        return { text: nextReply, model: choice.mode === 'provider' ? choice.model : 'auto-model' }
      },
      isConversationTainted: () => tainted,
      conversationFor: (id) => (id === conv.id ? conv : null),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'ccc3333',
      gitChangedFiles: async () => []
    })
    svc.setEnabled(true)
    await svc.setProject({
      projectPath: repoDir,
      enabled: true,
      model: { mode: 'provider', providerId: 'custom-p1', model: 'claude-sonnet-4-6' },
      writePolicy: 'draft'
    })

    // First refresh in draft mode -> creates pending draft using the project's chosen model.
    const first = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    expect(first.draftIds).toHaveLength(1)
    expect(seenChoices[0]).toEqual({ mode: 'provider', providerId: 'custom-p1', model: 'claude-sonnet-4-6' })
    await svc.acceptDraft({ draftId: first.draftIds[0]! })

    // Switch project to auto-fact: untainted update auto-commits directly.
    await svc.setProject({ projectPath: repoDir, writePolicy: 'auto-fact' })
    const second = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    expect(second.updatedPageIds).toEqual(['modules/src-auth'])
    expect(second.draftIds).toHaveLength(0)

    // External taint overrides auto-fact and forces pending draft with tainted=true (queued asynchronously).
    tainted = true
    const proposed = await svc.proposeFromConversation({
      conversationId: conv.id,
      relatedFiles: ['src/auth/index.ts'],
      summaryOfChanges: '来自网页的建议'
    })
    expect(proposed.queued).toBe(true)
    expect(proposed.targetPageId).toBe('modules/src-auth')
    await svc.whenIdle(repoDir)
    const drafts = await svc.listDrafts({ projectPath: repoDir, status: 'pending' })
    expect(drafts.some((d) => d.targetPageId === 'modules/src-auth' && d.tainted)).toBe(true)

    // Secret detection rejects output containing an API key token.
    tainted = false
    nextReply = validModelJson('认证模块', ' token=sk-ant-api03-1234567890abcdef1234567890abcdef')
    await expect(svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })).rejects.toThrow(/密钥或令牌/)
    svc.close()
  })

  it('tracks file heat deduplicated per conversation and surfaces heat candidates', async () => {
    const svc = new ProjectWikiService(store, {
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      runModel: async () => ({ text: validModelJson(), model: 'm1' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'ddd4444',
      gitChangedFiles: async () => []
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true })

    // Simulate 3 separate conversations reading src/auth/index.ts (plus duplicate reads inside conv 1).
    const c1 = '11111111-1111-4111-8111-111111111111'
    const c2 = '22222222-2222-4222-8222-222222222222'
    const c3 = '33333333-3333-4333-8333-333333333333'
    for (const cid of [c1, c1, c2, c3]) {
      svc.observeToolItem(makeConversation(repoDir, { id: cid }), {
        id: `t-${cid}`,
        stageId: 's1',
        revision: 1,
        at: Date.now(),
        kind: 'tool',
        name: 'Read',
        title: path.join(repoDir, 'src', 'auth', 'index.ts'),
        input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
        status: 'done',
        output: null,
        diffs: []
      })
    }

    const stats = await svc.stats(repoDir)
    expect(stats.heatCandidates).toHaveLength(1)
    expect(stats.heatCandidates[0]!.moduleDir).toBe('src/auth')
    expect(stats.heatCandidates[0]!.readSessions).toBe(3)
    svc.close()
  })

  it('auto-maintains drafts on settled turns according to off / on-edit / on-activity modes and deduplicates pending drafts', async () => {
    let modelCalls = 0
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      runModel: async () => {
        modelCalls++
        return { text: validModelJson('认证模块'), model: 'm1' }
      },
      conversationFor: () => conv,
      resolveProject: async (folder) => folder,
      gitHead: async () => 'eee5555',
      gitChangedFiles: async () => [],
      quietDebounceMs: 0,
      pageCooldownMs: 0
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, autoMaintain: 'off' })

    const editTool = {
      id: 't-edit-1',
      stageId: 's1',
      revision: 1,
      at: Date.now(),
      kind: 'tool' as const,
      name: 'Edit',
      title: path.join(repoDir, 'src', 'auth', 'index.ts'),
      input: null,
      status: 'done' as const,
      output: null,
      diffs: [{ path: path.join(repoDir, 'src', 'auth', 'index.ts'), change: 'update' as const, patch: '+login()' }]
    }

    // Mode 'off' triggers nothing on turn end.
    svc.observeToolItem(conv, editTool)
    expect(await svc.onTurnDone(conv)).toEqual({ triggered: 0 })
    expect(modelCalls).toBe(0)

    // Mode 'on-edit' respects custom minEditedFiles threshold (raising to 2 filters out 1-file tweaks).
    svc.updateGlobalSettings({ autoThresholds: { minEditedFiles: 2 } })
    await svc.setProject({ projectPath: repoDir, autoMaintain: 'on-edit' })
    svc.observeToolItem(conv, editTool)
    expect(await svc.onTurnDone(conv)).toEqual({ triggered: 0 })
    expect(modelCalls).toBe(0)

    svc.updateGlobalSettings({ autoThresholds: { minEditedFiles: 1 } })
    svc.observeToolItem(conv, editTool)
    expect(await svc.onTurnDone(conv)).toEqual({ triggered: 1 })
    expect(modelCalls).toBe(1)
    expect((await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))).toHaveLength(1)

    // Second edit turn while the same page already has a pending draft skips duplicate draft creation.
    svc.observeToolItem(conv, editTool)
    expect(await svc.onTurnDone(conv)).toEqual({ triggered: 0 })
    expect(modelCalls).toBe(1)

    // Read-only subagent session never triggers auto-maintain even with edits.
    const subagentConv = makeConversation(repoDir, {
      id: '22222222-2222-4222-8222-222222222222',
      agentCallId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    })
    svc.observeToolItem(subagentConv, editTool)
    expect(await svc.onTurnDone(subagentConv)).toEqual({ triggered: 0 })

    // Mode 'on-activity' triggers on read-only exploration when >= 3 files in an undocumented module are read.
    await mkdir(path.join(repoDir, 'src', 'billing'), { recursive: true })
    for (const f of ['a.ts', 'b.ts', 'c.ts']) {
      await writeFile(path.join(repoDir, 'src', 'billing', f), `export const ${f[0]} = 1\n`, 'utf8')
    }
    await svc.setProject({ projectPath: repoDir, autoMaintain: 'on-activity' })
    for (const f of ['a.ts', 'b.ts', 'c.ts']) {
      svc.observeToolItem(conv, {
        id: `t-read-${f}`,
        stageId: 's1',
        revision: 1,
        at: Date.now(),
        kind: 'tool',
        name: 'Read',
        title: path.join(repoDir, 'src', 'billing', f),
        input: null,
        status: 'done',
        output: null,
        diffs: []
      })
    }
    expect(await svc.onTurnDone(conv)).toEqual({ triggered: 1 })
    expect(modelCalls).toBe(2)
    svc.close()
  })

  it('forbids tool calls in maintenance prompts and persists categorized errors across restarts', async () => {
    let receivedPrompt = ''
    let shouldFail = true
    const conv = makeConversation(repoDir)
    const svc1 = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        receivedPrompt = prompt
        if (shouldFail) throw new Error('the agent called a tool: view_file')
        return { text: validModelJson('认证模块'), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv,
      quietDebounceMs: 0,
      pageCooldownMs: 0
    })
    svc1.setEnabled(true)
    await svc1.setProject({ projectPath: repoDir, enabled: true, autoMaintain: 'on-edit' })

    const editTool = {
      id: 't-edit-err',
      stageId: 's1',
      revision: 1,
      at: Date.now(),
      kind: 'tool' as const,
      name: 'Edit',
      title: path.join(repoDir, 'src', 'auth', 'index.ts'),
      input: null,
      status: 'done' as const,
      output: null,
      diffs: [{ path: path.join(repoDir, 'src', 'auth', 'index.ts'), change: 'update' as const, patch: '+login()' }]
    }

    svc1.observeToolItem(conv, editTool)
    expect(await svc1.onTurnDone(conv)).toEqual({ triggered: 0 })
    expect(receivedPrompt).toContain('严禁调用任何文件读取、搜索、命令或外部工具')

    const failedProject = svc1.listProjects()[0]
    expect(failedProject?.lastError?.category).toBe('tool-blocked')
    expect(failedProject?.lastError?.message).toContain('【模型尝试调工具被中止】')
    expect(failedProject?.lastError?.message).toContain('view_file')
    svc1.close()
    store.close()

    // Reopen fresh store/service to confirm the persisted error survives restarts and clears via clearError.
    const store2 = new ProjectWikiStore(wikiRoot)
    const svc2 = new ProjectWikiService(store2, {
      runModel: async () => ({ text: validModelJson('认证模块'), model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv,
      quietDebounceMs: 0,
      pageCooldownMs: 0
    })
    svc2.setEnabled(true)
    try {
      const persistedJob = await svc2.jobState(repoDir)
      expect(persistedJob.lastErrorDetail?.category).toBe('tool-blocked')
      expect(persistedJob.lastError).toContain('【模型尝试调工具被中止】')

      const cleared = await svc2.setProject({ projectPath: repoDir, clearError: true })
      expect(cleared.lastError).toBeNull()
      expect((await svc2.jobState(repoDir)).lastError).toBeNull()

      // Successful run also leaves lastError null.
      shouldFail = false
      svc2.observeToolItem(conv, editTool)
      expect(await svc2.onTurnDone(conv)).toEqual({ triggered: 1 })
      expect(svc2.listProjects()[0]?.lastError).toBeNull()
    } finally {
      svc2.close()
      store2.close()
    }
  })

  it('allows long drafts without rejecting and supports in-place AI condensation', async () => {
    const conv = makeConversation(repoDir)
    let callCount = 0
    let lastPrompt = ''
    const longContent = '详细业务流程与字段说明。'.repeat(260)
    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        callCount++
        lastPrompt = prompt
        if (callCount === 1) {
          return {
            text: JSON.stringify({
              title: '认证模块',
              summary: '认证与登录流程',
              sections: [
                { heading: '## 1. 职责与边界', content: longContent },
                { heading: '## 2. 关键文件表', content: '| 相对路径 | 职责 |\n|---|---|\n| src/auth/index.ts | 核心入口 |' },
                { heading: '## 3. 核心流程与状态流转', content: '1. 校验输入\n2. 写入状态' },
                { heading: '## 4. 隐性约束与踩坑记录', content: '保持单点定义。' }
              ]
            }),
            model: 'test-model'
          }
        }
        return { text: validModelJson('认证模块'), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, density: 'compact', writePolicy: 'draft' })

    const created = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth', files: ['src/auth/index.ts'] })
    expect(created.draftIds).toHaveLength(1)
    const draftId = created.draftIds[0]!
    const draftBefore = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))[0]!
    expect(draftBefore.proposedMarkdown.length).toBeGreaterThan(2_400)

    // Condense the same pending draft in-place without creating duplicate drafts.
    const condensed = await svc.refresh({ projectPath: repoDir, draftId, condense: true })
    expect(condensed.draftIds).toEqual([draftId])
    expect(lastPrompt).toContain('精简优化器')
    expect(lastPrompt).toContain('严禁调用任何文件读取、搜索、命令或外部工具')
    const pendingAfter = await svc.listDrafts({ projectPath: repoDir, status: 'pending' })
    expect(pendingAfter).toHaveLength(1)
    expect(pendingAfter[0]!.id).toBe(draftId)
    expect(pendingAfter[0]!.proposedMarkdown.length).toBeLessThan(draftBefore.proposedMarkdown.length)
    svc.close()
  })

  it('incrementally syncs new directories and files with 0 tokens on cooldown, HEAD change, and lint without overwriting curated bodies', async () => {
    await mkdir(path.join(repoDir, 'src', 'utils'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'utils', 'format.ts'), 'export const fmt = () => ""\n', 'utf8')

    let nowMs = 1_700_000_000_000
    let currentHead = 'aaa1111'
    let modelCalls = 0
    const changedRepos: Array<string | null> = []

    const svc = new ProjectWikiService(store, {
      now: () => nowMs,
      runModel: async () => {
        modelCalls++
        return { text: validModelJson(), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => currentHead,
      gitChangedFiles: async () => [],
      changed: (repoKey) => changedRepos.push(repoKey),
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true })

    // Populate modules/src-auth so it has a curated body and status = 'fresh', while modules/src-utils stays 'empty'.
    const curatedBody = '## 1. 职责与边界\n\nCURATED_AUTH_BODY_DO_NOT_OVERWRITE。\n\n## 2. 关键文件表\n\n| src/auth/index.ts | 入口 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '登录与会话鉴权',
      sources: ['src/auth/index.ts'],
      markdown: curatedBody
    })

    // Add a brand-new module directory, a new file in the empty module, and a new file in the curated module.
    await mkdir(path.join(repoDir, 'src', 'payments'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'payments', 'checkout.ts'), 'export const pay = () => true\n', 'utf8')
    await writeFile(path.join(repoDir, 'src', 'utils', 'parse.ts'), 'export const parse = () => ({})\n', 'utf8')
    await writeFile(path.join(repoDir, 'src', 'auth', 'oauth.ts'), 'export const oauth = () => true\n', 'utf8')

    // Within 10-minute cooldown and same HEAD -> index() fast-paths without rescanning.
    const cachedIdx = await svc.index({ projectPath: repoDir })
    expect(cachedIdx.entries.some((e) => e.pageId === 'modules/src-payments')).toBe(false)
    expect(cachedIdx.entries.find((e) => e.pageId === 'modules/src-auth')?.sources).toEqual(['src/auth/index.ts'])
    expect(modelCalls).toBe(0)

    // After cooldown expires (> 10 min), index() runs 0-token additive sync across all 3 cases.
    nowMs += 11 * 60_000
    const syncedIdx = await svc.index({ projectPath: repoDir })
    const payments = syncedIdx.entries.find((e) => e.pageId === 'modules/src-payments')
    expect(payments?.status).toBe('empty')
    expect(payments?.sources).toEqual(['src/payments/checkout.ts'])

    const utils = syncedIdx.entries.find((e) => e.pageId === 'modules/src-utils')
    expect(utils?.status).toBe('empty')
    expect(utils?.sources).toEqual(expect.arrayContaining(['src/utils/format.ts', 'src/utils/parse.ts']))

    const auth = syncedIdx.entries.find((e) => e.pageId === 'modules/src-auth')
    // V2.1: pure addition marks freshness='incomplete' while keeping status='fresh' (existing body stays accurate).
    expect(auth?.status).toBe('fresh')
    expect(auth?.freshness).toBe('incomplete')
    expect(auth?.unverifiedSources).toEqual(['src/auth/oauth.ts'])
    expect(auth?.sources).toEqual(['src/auth/index.ts', 'src/auth/oauth.ts'])

    // Reading the curated page preserves its untouched Markdown body and emits calm incomplete guidance.
    const authRead = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: false })
    expect(authRead.markdown).toContain('CURATED_AUTH_BODY_DO_NOT_OVERWRITE')
    expect(authRead.page.status).toBe('fresh')
    expect(authRead.page.freshness).toBe('incomplete')
    expect(authRead.staleWarning).toContain('已有内容与原源码一致')
    expect(authRead.staleWarning).toContain('待补充源码文件')

    // When git HEAD changes inside cooldown, index() immediately rescans with 0 tokens.
    await mkdir(path.join(repoDir, 'src', 'orders'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'orders', 'cart.ts'), 'export const cart = []\n', 'utf8')
    currentHead = 'bbb2222'
    const headChangedIdx = await svc.index({ projectPath: repoDir })
    expect(headChangedIdx.entries.some((e) => e.pageId === 'modules/src-orders' && e.status === 'empty')).toBe(true)

    // lint() always forces a 0-token resync regardless of cooldown or unchanged HEAD.
    await mkdir(path.join(repoDir, 'src', 'reporting'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'reporting', 'report.ts'), 'export const report = () => null\n', 'utf8')
    const lintReport = await svc.lint(repoDir)
    expect(lintReport.addedPages).toBe(1)
    expect(lintReport.addedFiles).toBe(1)
    expect(lintReport.issues.some((i) => i.pageId === 'modules/src-auth' && i.kind === 'stale' && i.detail.includes('待补充') && i.detail.includes('src/auth/oauth.ts'))).toBe(true)
    expect(modelCalls).toBe(0)
    expect(changedRepos.length).toBeGreaterThan(0)

    // Deleting the newly added uncommitted file recovers modules/src-auth back to 'fresh' immediately.
    await unlink(path.join(repoDir, 'src', 'auth', 'oauth.ts'))
    const recoveredIdx = await svc.index({ projectPath: repoDir })
    expect(recoveredIdx.entries.find((e) => e.pageId === 'modules/src-auth')?.status).toBe('fresh')
    expect(recoveredIdx.entries.find((e) => e.pageId === 'modules/src-auth')?.freshness).toBe('fresh')
    svc.close()
  })

  it('includes uncommitted source excerpts on updates, supports absolute/empty captureConversation, aborts cleared in-flight runs, and keeps page density on condense', async () => {
    await writeFile(path.join(repoDir, 'index.ts'), 'export const rootEntry = 1\n', 'utf8')
    await writeFile(path.join(repoDir, 'src', 'main.ts'), 'export const srcEntry = 2\n', 'utf8')

    let lastPrompt = ''
    const gate: { started?: () => void; release?: () => void } = {}
    const modelStarted = new Promise<void>((resolve) => { gate.started = resolve })
    let holdModel = false
    const conv = makeConversation(repoDir)

    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        lastPrompt = prompt
        if (holdModel) {
          gate.started?.()
          await new Promise<void>((resolve) => { gate.release = resolve })
        }
        return { text: validModelJson('认证模块'), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv,
      conversationSummaryFor: (id) => id === conv.id
        ? { title: '认证改造讨论', text: '讨论了绝对路径与纯讨论沉淀', files: [path.join(repoDir, 'src', 'auth', 'index.ts')] }
        : { title: '纯架构方案讨论', text: '没有改代码但产出了重要架构决定', files: [] }
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, density: 'compact', writePolicy: 'auto-fact' })

    // P1-1: Root file and direct src/main.ts are both scanned alongside src/auth/index.ts.
    const initialIdx = await svc.index({ projectPath: repoDir })
    expect(initialIdx.entries.some((e) => e.pageId === 'modules/root' && e.sources.includes('index.ts'))).toBe(true)
    expect(initialIdx.entries.some((e) => e.pageId === 'modules/src' && e.sources.includes('src/main.ts'))).toBe(true)

    // Populate modules/src-auth as compact fresh at commit aaa1111.
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '认证入口',
      sources: ['src/auth/index.ts'],
      density: 'compact',
      markdown: '## 1. 职责与边界\n\n旧内容。\n\n## 2. 关键文件表\n\n| src/auth/index.ts | 入口 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    })

    // P0-1: Updating an existing populated page with a newly created uncommitted file still feeds its source excerpt to the model.
    await writeFile(path.join(repoDir, 'src', 'auth', 'sso.ts'), 'export function ssoUniqueMarker() { return 42 }\n', 'utf8')
    await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth', files: ['src/auth/sso.ts'] })
    expect(lastPrompt).toContain('ssoUniqueMarker')

    // P1-4: Condensing a compact page after switching project default density to illustrated keeps compact AND forces draft review even under auto-fact.
    await svc.setProject({ projectPath: repoDir, density: 'illustrated', writePolicy: 'auto-fact' })
    const condensed = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth', condense: true })
    expect(condensed.draftIds).toHaveLength(1)
    expect(condensed.updatedPageIds).toHaveLength(0)
    expect(lastPrompt).toContain('档位：compact')

    // P0-2: captureConversation normalizes absolute paths AND captures pure-discussion (0-file) chats as decisions/.
    const capAbs = await svc.captureConversation({ projectPath: repoDir, conversationId: conv.id })
    expect(capAbs.draftId).not.toBeNull()
    expect(capAbs.targetPageId).toBe('modules/src-auth')

    const capPure = await svc.captureConversation({ projectPath: repoDir, conversationId: '99999999-9999-4999-8999-999999999999' })
    expect(capPure.draftId).not.toBeNull()
    expect(capPure.targetPageId.startsWith('decisions/')).toBe(true)

    // P0-3: Clearing project while a model call is in flight discards zombie writes cleanly.
    holdModel = true
    const inFlight = svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    await modelStarted
    await svc.clearProject(repoDir)
    gate.release?.()
    const aborted = await inFlight
    expect(aborted.draftIds).toEqual([])
    expect(aborted.updatedPageIds).toEqual([])
    expect(store.listPages((await svc.canonicalRepo(repoDir)).repoKey)).toEqual([])
    expect(store.listDrafts((await svc.canonicalRepo(repoDir)).repoKey)).toEqual([])
    svc.close()
  })

  it('parses native Markdown, fenced Markdown with inner mermaid, fenced JSON with inner mermaid, repaired JSON, and oversized metadata', () => {
    // 1. Native Markdown wrapped in ```markdown with conversational filler and inner ```mermaid block.
    const mdReply = [
      '好的，这是精简后的 Wiki 文档：',
      '```markdown',
      'TITLE: "扩展核心模块"',
      `SUMMARY: ${'这是一段超过两百四十字的摘要说明'.repeat(25)}`,
      '',
      '## 0、背景与结构图',
      '```mermaid',
      'flowchart LR',
      '  A["扩展页"] --> B["草稿合并"]',
      '```',
      '',
      '## 1. 职责与边界',
      '- 处理扩展端消息与 `sessionState && !sessionState.token` 校验。',
      '',
      '## 2：关键文件表',
      '| 相对路径 | 职责 |',
      '|---|---|',
      '| src/auth/index.ts | 核心入口 |',
      '',
      '## 核心流程与状态流转',
      '1. 读取快照 2. 提交合并',
      '',
      '## 4. 隐性约束与踩坑记录',
      '- `AuthDialog` 捕获 `not found` 错误。',
      '```',
      '希望以上精简结果有帮助！'
    ].join('\n')
    const parsedMd = parseWikiModelReply(mdReply)
    expect(parsedMd.ok).toBe(true)
    if (parsedMd.ok) {
      expect(parsedMd.format).toBe('markdown')
      expect(parsedMd.title).toBe('扩展核心模块')
      expect(parsedMd.summary?.length).toBeLessThanOrEqual(240)
      expect(parsedMd.sections).toHaveLength(5)
      expect(parsedMd.sections[0]!.heading).toBe('## 0. 背景与结构图')
      expect(parsedMd.sections[0]!.content).toContain('```mermaid')
      expect(parsedMd.sections[0]!.content).toContain('flowchart LR')
      expect(parsedMd.sections[3]!.heading).toBe('## 3. 核心流程与状态流转')
      expect(parsedMd.sections[4]!.content).not.toContain('希望以上精简结果有帮助')
    }

    // 2. JSON wrapped in ```json containing inner ```mermaid code block (previously truncated by non-greedy regex).
    const fencedJsonWithMermaid = [
      '```json',
      JSON.stringify({
        title: '图文认证模块',
        summary: '含 Mermaid 流程图的 JSON 输出',
        sections: [
          { heading: '## 0. 背景与结构图', content: '```mermaid\nflowchart TD\n  A["输入"] --> B["输出"]\n```' },
          { heading: '## 1. 职责与边界', content: '负责登录。' },
          { heading: '## 2. 关键文件表', content: '| src/auth/index.ts | 入口 |' },
          { heading: '## 3. 核心流程与状态流转', content: '1. 登录' },
          { heading: '## 4. 隐性约束与踩坑记录', content: '无' }
        ]
      }, null, 2),
      '```'
    ].join('\n')
    const parsedJson = parseWikiModelReply(fencedJsonWithMermaid)
    expect(parsedJson.ok).toBe(true)
    if (parsedJson.ok) {
      expect(parsedJson.format).toBe('json')
      expect(parsedJson.sections).toHaveLength(5)
      expect(parsedJson.sections[0]!.content).toContain('flowchart TD')
    }

    // 3. JSON with minor LLM slips: trailing comma, unescaped newline inside string, and Windows backslash path.
    const sloppyJson = [
      '{',
      '  "title": "容错测试",',
      '  "sections": [',
      '    { "heading": "1. 职责与边界", "content": "第一行',
      '路径 D:\\repo\\src\\auth.ts", },',
      '  ],',
      '}'
    ].join('\n')
    const parsedSloppy = parseWikiModelReply(sloppyJson)
    expect(parsedSloppy.ok).toBe(true)
    if (parsedSloppy.ok) {
      expect(parsedSloppy.sections[0]!.heading).toBe('## 1. 职责与边界')
      expect(parsedSloppy.sections[0]!.content).toContain('src\\auth.ts')
    }

    // 4. Truncated JSON reports specific truncation sub-reason instead of generic error.
    const truncated = parseWikiModelReply('```json\n{"title":"半截","sections":[{"heading":"## 1. 职责","content":"未闭合')
    expect(truncated.ok).toBe(false)
    if (!truncated.ok) {
      expect(truncated.reason).toBe('json-truncated')
      expect(truncated.detail).toContain('截断')
    }
  })

  it('automatically retries once on bad format or missing sections and succeeds with native Markdown output', async () => {
    const prompts: string[] = []
    let attempt = 0
    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        prompts.push(prompt)
        attempt++
        if (attempt === 1) {
          // Attempt 1: pure conversational reply with no Wiki sections -> triggers 1 format-repair retry.
          return { text: '好的，我先看一下这部分代码再给你总结。', model: 'gemini-4-hydrogen' }
        }
        // Attempt 2: clean native Markdown output.
        return {
          text: [
            'TITLE: 认证模块',
            'SUMMARY: 负责登录校验与令牌管理',
            '',
            '## 1. 职责与边界',
            '- 只负责认证，不管权限配置。',
            '',
            '## 2. 关键文件表',
            '| 相对路径 | 职责 |',
            '|---|---|',
            '| src/auth/index.ts | 登录入口 |',
            '',
            '## 3. 核心流程与状态流转',
            '1. 接收凭据 2. 校验返回',
            '',
            '## 4. 隐性约束与踩坑记录',
            '- 不要绕过统一校验。'
          ].join('\n'),
          model: 'gemini-4-hydrogen'
        }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'fff6666',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, writePolicy: 'draft' })

    const res = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    expect(res.draftIds).toHaveLength(1)
    expect(attempt).toBe(2)
    expect(prompts[0]).toContain('直接输出纯 Markdown')
    expect(prompts[1]).toContain('格式重试')
    expect(prompts[1]).toContain('严禁调用任何文件读取、搜索、命令或外部工具')

    const draft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))[0]!
    expect(draft.title).toBe('认证模块')
    expect(draft.summary).toBe('负责登录校验与令牌管理')
    expect(draft.proposedMarkdown).toContain('## 1. 职责与边界')
    expect(draft.proposedMarkdown).toContain('## 4. 隐性约束与踩坑记录')

    // When both attempts fail format check, surface the specific categorized error.
    let badCalls = 0
    const svcFail = new ProjectWikiService(store, {
      runModel: async () => {
        badCalls++
        return { text: '{"title":"截断","sections":[{"heading":"## 1. 职责","content":"半截内容', model: 'bad-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'fff6666',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svcFail.setEnabled(true)
    await expect(svcFail.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })).rejects.toThrow(/截断/)
    expect(badCalls).toBe(2)
    expect(svcFail.listProjects()[0]?.lastError?.category).toBe('invalid-output')

    svcFail.close()
    svc.close()
  })

  it('treats NO_CHANGE as a normal outcome and logs the head of a reply that fails the format check', async () => {
    const replies: string[] = []
    const svc = new ProjectWikiService(store, {
      runModel: async () => ({ text: replies.shift() ?? '', model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'fff6666',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, writePolicy: 'auto-fact' })
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '登录与会话鉴权',
      sources: ['src/auth/index.ts'],
      markdown: '## 1. 职责与边界\n\n处理登录。\n\n## 2. 关键文件表\n\n| 相对路径 | 职责 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    })
    const repoKey = svc.listProjects()[0]!.repoKey

    // A prose refusal on the first attempt is retried once; the sentinel then ends the run without an error.
    replies.push('这次改动与页面内容无关。', 'NO_CHANGE')
    const unchanged = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    expect(unchanged.draftIds).toHaveLength(0)
    expect(unchanged.updatedPageIds).toHaveLength(0)
    expect(svc.listProjects()[0]!.lastError).toBeNull()

    // Two replies without sections still fail, and log.md keeps enough of the reply to tell why.
    replies.push('好的，我先看一下这部分代码。', '好的，我先看一下这部分代码。')
    await expect(svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })).rejects.toThrow(/输出格式不符/)
    expect(svc.listProjects()[0]!.lastError?.category).toBe('invalid-output')
    const log = await readFile(path.join(store.repoDir(repoKey), 'log.md'), 'utf8')
    expect(log).toContain('no-change(manual) | modules/src-auth')
    expect(log).toContain('模型回复开头：好的，我先看一下这部分代码。')
    svc.close()
  })

  it('counts catalog reads asked for by an agent and not the panel ones', async () => {
    const conv = makeConversation(repoDir)
    let changeNotices = 0
    const svc = new ProjectWikiService(store, {
      runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => { changeNotices++ },
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true })

    const panel = await svc.index({ projectPath: repoDir })
    expect(panel.indexReadCount).toBe(0)
    expect(panel.lastIndexReadAt).toBeNull()
    // The first call builds the skeleton and announces that; it is the baseline, not a catalog read.
    const baseline = changeNotices

    const asked = await svc.index({ conversationId: conv.id })
    expect(asked.indexReadCount).toBe(1)
    expect(asked.lastIndexReadAt).toEqual(expect.any(Number))
    // The panel learns of the call so it reloads the overview.
    expect(changeNotices).toBe(baseline + 1)
    expect((await svc.index({ projectPath: repoDir })).indexReadCount).toBe(1)
    expect(changeNotices).toBe(baseline + 1)
    expect((await svc.index({ conversationId: conv.id })).indexReadCount).toBe(2)
    svc.close()
  })

  it('updates the draft still waiting for review instead of adding a second one', async () => {
    const prompts: string[] = []
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        prompts.push(prompt)
        return {
          text: prompts.length === 1
            ? validModelJson('认证模块')
            : '## 4. 隐性约束与踩坑记录\n\n- 改接口时同步更新协议校验和调用方。',
          model: 'test-model'
        }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, writePolicy: 'draft' })
    const propose = () => svc.proposeFromConversation({ conversationId: conv.id, relatedFiles: ['src/auth/index.ts'], summaryOfChanges: '补充认证模块说明' })

    const first = await propose()
    await svc.whenIdle(repoDir)
    const original = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))[0]!
    expect(original.proposedMarkdown).toContain('只处理核心业务，不碰外围逻辑。')

    await propose()
    await svc.whenIdle(repoDir)
    const pending = await svc.listDrafts({ projectPath: repoDir, status: 'pending' })
    expect(pending).toHaveLength(1)
    expect(pending[0]!.id).toBe(original.id)
    // The second proposal starts from the first draft, so its untouched sections carry over.
    expect(prompts[1]).toContain('当前待审核草稿正文')
    expect(prompts[1]).toContain('只处理核心业务，不碰外围逻辑。')
    expect(pending[0]!.proposedMarkdown).toContain('只处理核心业务，不碰外围逻辑。')
    expect(pending[0]!.proposedMarkdown).toContain('改接口时同步更新协议校验和调用方。')
    expect(first.queued).toBe(true)
    svc.close()
  })

  it('dynamically distributes excerpt budget across >8 files and applies per-section concise quotas + compression targets', async () => {
    await mkdir(path.join(repoDir, 'packages', 'shared'), { recursive: true })
    const sharedFiles: string[] = []
    for (let i = 1; i <= 16; i++) {
      const name = `mod-${String(i).padStart(2, '0')}.ts`
      const rel = `packages/shared/${name}`
      sharedFiles.push(rel)
      await writeFile(
        path.join(repoDir, 'packages', 'shared', name),
        `export const MARKER_${String(i).padStart(2, '0')} = ${i}\n${'// detail line\n'.repeat(250)}`,
        'utf8'
      )
    }

    const prompts: string[] = []
    const verboseBody = [
      '## 1. 职责与边界', '冗余背景说明。'.repeat(120),
      '## 2. 关键文件表', '| packages/shared/mod-01.ts | 很长的重复说明 |'.repeat(40),
      '## 3. 核心流程与状态流转', '重复流程说明。'.repeat(120),
      '## 4. 隐性约束与踩坑记录', '核心约束说明。'.repeat(120)
    ].join('\n\n')
    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        prompts.push(prompt)
        if (prompts.length === 1) {
          return { text: `TITLE: 共享包\nSUMMARY: 跨端共享模块\n\n${verboseBody}`, model: 'test-model' }
        }
        // Return condensed Markdown WITHOUT backticks around filenames to prove ensureWikiFileCodeSpans restores clickable links.
        return {
          text: [
            'TITLE: 共享包',
            'SUMMARY: 跨端共享模块',
            '',
            '## 1. 职责与边界',
            '- 负责共享契约。',
            '',
            '## 2. 关键文件表',
            '| 相对路径 | 职责 |',
            '|---|---|',
            '| packages/shared/mod-01.ts / mod-02.ts | 核心入口与辅助 |',
            '',
            '## 3. 核心流程与状态流转',
            '1. mod-01.ts → mod-02.ts',
            '',
            '## 4. 隐性约束与踩坑记录',
            '- 改契约同步 mod-02.ts。'
          ].join('\n'),
          model: 'test-model'
        }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'ggg7777',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, density: 'compact', writePolicy: 'draft' })

    const created = await svc.refresh({ projectPath: repoDir, pageId: 'modules/packages-shared', files: sharedFiles })
    expect(created.draftIds).toHaveLength(1)
    // All 16 files (beyond the previous 8-file cap) are covered in excerpts while keeping prompt size bounded.
    expect(prompts[0]).toContain('MARKER_01')
    expect(prompts[0]).toContain('MARKER_16')
    expect(prompts[0]).toContain('篇幅硬目标：正文控制在约 1600 字以内')
    expect(prompts[0]).toContain('禁止跨章节重复')
    expect(prompts[0]!.length).toBeLessThan(32_000)

    // Condensing the verbose draft enforces explicit percentage drop + deletion checklist and keeps file links backticked.
    const condensed = await svc.refresh({ projectPath: repoDir, draftId: created.draftIds[0]!, condense: true })
    expect(prompts[1]).toContain('精简必删清单')
    expect(prompts[1]).toContain('至少删减')
    expect(prompts[1]).toContain('约 1600 字以内')
    const condensedDraft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' })).find((d) => d.id === condensed.draftIds[0])
    expect(condensedDraft?.proposedMarkdown).toContain('| `packages/shared/mod-01.ts` / `mod-02.ts` |')
    expect(condensedDraft?.proposedMarkdown).toContain('1. `mod-01.ts` → `mod-02.ts`')
    svc.close()
  })

  it('batches turn edits in a quiet window with pendingQueue, 30-min page cooldown, daily auto limit, and 5-failure circuit breaker', async () => {
    await mkdir(path.join(repoDir, 'src', 'orders'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'orders', 'order.ts'), 'export const order = 1\n', 'utf8')
    let nowMs = 1_700_000_000_000
    let failModel = false
    let modelCalls = 0
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      now: () => nowMs,
      quietDebounceMs: 300_000,
      pageCooldownMs: 30 * 60_000,
      runModel: async () => {
        modelCalls++
        if (failModel) throw new Error('HTTP 503 service unavailable')
        return { text: validModelJson('认证模块'), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    svc.updateGlobalSettings({ dailyAutoLimit: 2 })
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'auto' })

    const makeEdit = (rel: string, idx: number) => ({
      id: `t-edit-${idx}`,
      stageId: 's1',
      revision: 1,
      at: nowMs,
      kind: 'tool' as const,
      name: 'Edit',
      title: path.join(repoDir, rel),
      input: null,
      status: 'done' as const,
      output: null,
      diffs: [{ path: path.join(repoDir, rel), change: 'update' as const, patch: '+x' }]
    })

    // First turn buffers in quiet window instead of calling LLM immediately.
    svc.observeToolItem(conv, makeEdit('src/auth/index.ts', 1))
    const q1 = await svc.onTurnDone(conv)
    expect(q1).toEqual({ triggered: 0, queued: 1 })
    expect(modelCalls).toBe(0)
    const queue = await svc.pendingQueue(repoDir)
    expect(queue).toHaveLength(1)
    expect(queue[0]!.targetPageId).toBe('modules/src-auth')
    expect(queue[0]!.scheduledAt).toBe(nowMs + 300_000)

    // Dismissing clears the pending module without calling LLM.
    await svc.dismissPending({ projectPath: repoDir, targetPageId: 'modules/src-auth' })
    expect(await svc.pendingQueue(repoDir)).toHaveLength(0)

    // Re-queue and flush explicitly -> runs once and updates autoRunsToday.
    svc.observeToolItem(conv, makeEdit('src/auth/index.ts', 2))
    await svc.onTurnDone(conv)
    const flushed1 = await svc.flushQuietQueue(repoDir)
    expect(flushed1).toEqual({ triggered: 1 })
    expect(modelCalls).toBe(1)
    expect(svc.listProjects()[0]?.autoRunsToday).toBe(1)

    // Within 30-min page cooldown, same page is skipped on next flush.
    nowMs += 5 * 60_000
    svc.observeToolItem(conv, makeEdit('src/auth/index.ts', 3))
    await svc.onTurnDone(conv)
    expect(await svc.flushQuietQueue(repoDir)).toEqual({ triggered: 0 })
    expect(modelCalls).toBe(1)

    // After cooldown expires, second run hits dailyAutoLimit = 2, blocking a third auto run on the same day.
    nowMs += 31 * 60_000
    svc.observeToolItem(conv, makeEdit('src/orders/order.ts', 4))
    await svc.onTurnDone(conv)
    expect(await svc.flushQuietQueue(repoDir)).toEqual({ triggered: 1 })
    expect(svc.listProjects()[0]?.autoRunsToday).toBe(2)

    nowMs += 31 * 60_000
    svc.observeToolItem(conv, makeEdit('src/auth/index.ts', 5))
    await svc.onTurnDone(conv)
    expect(await svc.flushQuietQueue(repoDir)).toEqual({ triggered: 0 })
    expect(modelCalls).toBe(2)

    // Raising dailyAutoLimit mid-day immediately unlocks remaining quota for new runs on the same day.
    svc.updateGlobalSettings({ dailyAutoLimit: 3 })
    svc.observeToolItem(conv, makeEdit('src/auth/index.ts', 51))
    await svc.onTurnDone(conv)
    expect(await svc.flushQuietQueue(repoDir)).toEqual({ triggered: 1 })
    expect(svc.listProjects()[0]?.autoRunsToday).toBe(3)
    expect(modelCalls).toBe(3)

    // Setting dailyAutoLimit = 0 (unlimited) bypasses the daily cap on the same day.
    svc.updateGlobalSettings({ dailyAutoLimit: 0 })
    nowMs += 31 * 60_000
    svc.observeToolItem(conv, makeEdit('src/orders/order.ts', 52))
    await svc.onTurnDone(conv)
    expect(await svc.flushQuietQueue(repoDir)).toEqual({ triggered: 1 })
    expect(svc.listProjects()[0]?.autoRunsToday).toBe(4)
    expect(modelCalls).toBe(4)

    // 5 consecutive failures trip autoPausedReason, pausing background runs until resumeAuto: true.
    failModel = true
    for (let i = 0; i < 5; i++) {
      await expect(svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })).rejects.toThrow()
    }
    const pausedProj = svc.listProjects()[0]!
    expect(pausedProj.consecutiveFailures).toBe(5)
    expect(pausedProj.autoPausedReason).toBeTruthy()

    // Advance to next day: paused project still refuses background onTurnDone until resumed.
    nowMs += 25 * 60 * 60_000
    svc.observeToolItem(conv, makeEdit('src/auth/index.ts', 6))
    expect(await svc.onTurnDone(conv)).toEqual({ triggered: 0 })

    const resumed = await svc.setProject({ projectPath: repoDir, resumeAuto: true })
    expect(resumed.consecutiveFailures).toBe(0)
    expect(resumed.autoPausedReason).toBeNull()
    svc.close()
  })

  it('supports lazy auto mode with revision snapshots and 1-click rollback while enforcing all 3 hard redlines', async () => {
    let version = 1
    const convNormal = makeConversation(repoDir)
    const convRoutine = makeConversation(repoDir, {
      id: '44444444-4444-4444-8444-444444444444',
      routineId: '55555555-5555-4555-8555-555555555555'
    })
    const svc = new ProjectWikiService(store, {
      quietDebounceMs: 0,
      pageCooldownMs: 0,
      runModel: async () => ({ text: validModelJson(`认证模块 v${version++}`), model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: (id) => (id === convRoutine.id ? convRoutine : convNormal)
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'auto' })

    // 1) Lazy auto publishes directly on first run and saves snapshots on subsequent auto-updates (capped at 3).
    const first = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    expect(first.updatedPageIds).toEqual(['modules/src-auth'])
    expect(first.draftIds).toEqual([])

    for (let i = 0; i < 4; i++) {
      await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    }
    const revs = await svc.revisions(repoDir, 'modules/src-auth')
    expect(revs).toHaveLength(3)
    expect(revs[0]!.title).toBe('认证模块 v4')
    expect((await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth' })).page.title).toBe('认证模块 v5')

    // 1-click rollback restores the previous published version and consumes that snapshot; confirming clears the rest.
    const rolled = await svc.rollbackPage({ projectPath: repoDir, pageId: 'modules/src-auth' })
    expect(rolled.page.title).toBe('认证模块 v4')
    expect(await svc.revisions(repoDir, 'modules/src-auth')).toHaveLength(2)

    await svc.confirmPageRevision(repoDir, 'modules/src-auth')
    expect(await svc.revisions(repoDir, 'modules/src-auth')).toHaveLength(0)

    // 2) Redline: unattended routineId ALWAYS forces draft review even in lazy auto mode.
    await svc.proposeFromConversation({
      conversationId: convRoutine.id,
      relatedFiles: ['src/auth/index.ts'],
      summaryOfChanges: '例程巡检发现的更新'
    })
    await svc.whenIdle(repoDir)
    const routineDrafts = await svc.listDrafts({ projectPath: repoDir, status: 'pending' })
    expect(routineDrafts.some((d) => d.targetPageId === 'modules/src-auth' && d.tainted)).toBe(true)

    // 3) Redline: decisions/ ALWAYS forces draft review even in lazy auto mode.
    const dec = await svc.refresh({ projectPath: repoDir, pageId: 'decisions/auth-policy', files: ['src/auth/index.ts'] })
    expect(dec.updatedPageIds).toEqual([])
    expect(dec.draftIds).toHaveLength(1)
    svc.close()
  })

  it('matches 0-token per-turn micro-hints with guardrails and tracks dual-track native wikiDir reads', async () => {
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true })
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '负责登录校验与令牌刷新',
      sources: ['src/auth/index.ts'],
      markdown: '## 1. 职责与边界\n\n处理登录。\n\n## 2. 关键文件表\n\n| `src/auth/index.ts` | 入口 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    })

    // Guardrails: short message (< 10 chars), @file mention, or explicit references all skip hinting.
    expect(await svc.matchHintForMessage(conv, '看下 auth')).toBeNull()
    expect(await svc.matchHintForMessage(conv, '帮我看下 @src/auth/index.ts 里登录怎么写的')).toBeNull()
    expect(await svc.matchHintForMessage(conv, '帮我排查一下认证模块的登录校验逻辑问题', true)).toBeNull()

    // Keyword/title match triggers micro-hint pointing at wikiDir file path; marking sent prevents repeat in same chat.
    const matched = await svc.matchHintForMessage(conv, '帮我排查一下认证模块的登录校验逻辑问题')
    expect(matched).not.toBeNull()
    expect(matched!.pageIds).toEqual(['modules/src-auth'])
    expect(matched!.hints[0]!.filePath).toContain(path.join('modules', 'src-auth.md'))

    svc.markHintsSent(matched!.repoKey, conv.id, matched!.pageIds)
    expect(await svc.matchHintForMessage(conv, '再看下认证模块的令牌刷新逻辑怎么写的')).toBeNull()

    // Dual-track telemetry: native Read(<wikiDir>/MAP.md) increments indexReadCount, and
    // native Read(<wikiDir>/modules/src-auth.md) increments fileReads + totalReads + hintsFollowed!
    const wikiDir = await svc.wikiDirFor(conv)
    expect(wikiDir).toBeTruthy()
    svc.observeToolItem(conv, {
      id: 't-read-map',
      stageId: 's1',
      revision: 1,
      at: Date.now(),
      kind: 'tool',
      name: 'Read',
      title: path.join(wikiDir!, 'MAP.md'),
      input: JSON.stringify({ file_path: path.join(wikiDir!, 'MAP.md') }),
      status: 'done',
      output: null,
      diffs: []
    })
    const readPageTool = {
      id: 't-read-wiki-page',
      stageId: 's1',
      revision: 1,
      at: Date.now(),
      kind: 'tool' as const,
      name: 'Read',
      title: path.join(wikiDir!, 'modules', 'src-auth.md'),
      input: JSON.stringify({ file_path: path.join(wikiDir!, 'modules', 'src-auth.md') }),
      status: 'done' as const,
      output: null,
      diffs: []
    }
    svc.observeToolItem(conv, readPageTool)
    // Duplicate emission of the same tool item must not double-count.
    svc.observeToolItem(conv, readPageTool)

    const idx = await svc.index({ projectPath: repoDir })
    expect(idx.indexReadCount).toBe(1)
    expect(idx.entries.find((e) => e.pageId === 'modules/src-auth')?.readCount).toBe(1)

    const st = await svc.stats(repoDir)
    expect(st.totalReads).toBe(1)
    expect(st.fileReads).toBe(1)
    expect(st.hintsShown).toBe(1)
    expect(st.hintsFollowed).toBe(1)
    svc.close()
  })

  it('filters non-source/pure-doc folders, blocks ambiguous cross-module routing, propagates AbortSignal, and rotates oversized log.md', async () => {
    await mkdir(path.join(repoDir, 'docs'), { recursive: true })
    await writeFile(path.join(repoDir, 'docs', 'guide.md'), '# Guide\n', 'utf8')
    await mkdir(path.join(repoDir, 'test-results'), { recursive: true })
    await writeFile(path.join(repoDir, 'test-results', 'run.json'), '{}\n', 'utf8')
    await mkdir(path.join(repoDir, '交付文件-v1'), { recursive: true })
    await writeFile(path.join(repoDir, '交付文件-v1', 'spec.md'), '# Spec\n', 'utf8')
    await mkdir(path.join(repoDir, 'notes'), { recursive: true })
    await writeFile(path.join(repoDir, 'notes', 'todo.md'), '# Todo\n', 'utf8')
    await mkdir(path.join(repoDir, 'src', 'billing'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'billing', 'pay.ts'), 'export const pay = 1\n', 'utf8')

    let observedSignal: AbortSignal | undefined
    const gate: { started?: () => void; release?: () => void } = {}
    const started = new Promise<void>((resolve) => { gate.started = resolve })
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, _prompt, options) => {
        observedSignal = options?.signal
        gate.started?.()
        await new Promise<void>((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(), { once: true })
          gate.release = resolve
        })
        return { text: validModelJson(), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'aaa1111',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true })

    // Non-source and pure-doc folders never appear as module skeletons.
    const idx = await svc.index({ projectPath: repoDir })
    const ids = idx.entries.map((e) => e.pageId)
    expect(ids).toContain('modules/src-auth')
    expect(ids).toContain('modules/src-billing')
    expect(ids.some((id) => id.includes('docs') || id.includes('test-results') || id.includes('notes'))).toBe(false)

    // Cross-module proposal spanning 2 modules evenly is rejected instead of stuffed into modules/root.
    await expect(svc.proposeFromConversation({
      conversationId: conv.id,
      relatedFiles: ['src/auth/index.ts', 'src/billing/pay.ts'],
      summaryOfChanges: '跨模块对比'
    })).rejects.toThrow(/跨越多个模块/)

    // Disabling Wiki aborts in-flight model AbortSignal immediately.
    const pendingRun = svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    await started
    expect(observedSignal?.aborted).toBe(false)
    svc.setEnabled(false)
    expect(observedSignal?.aborted).toBe(true)
    const aborted = await pendingRun
    expect(aborted.draftIds).toEqual([])
    expect(aborted.updatedPageIds).toEqual([])

    // log.md rotates cleanly once exceeding 200 KB.
    const repoKey = (await svc.canonicalRepo(repoDir)).repoKey
    const logPath = path.join(store.repoDir(repoKey), 'log.md')
    const big = Array.from({ length: 420 }, (_, i) => `## [2026-12-13 10:00] test-${i} | ${'x'.repeat(550)}\n`).join('\n')
    await writeFile(logPath, `# Project Wiki Log\n\n${big}`, 'utf8')
    await store.appendLog(repoKey, 'latest-entry', 'rotated-check')
    const afterLog = await readFile(logPath, 'utf8')
    expect(afterLog).toContain('latest-entry | rotated-check')
    expect(afterLog).not.toContain('test-0 |')
    expect(Buffer.byteLength(afterLog, 'utf8')).toBeLessThan(210 * 1024)
    svc.close()
  })

  it('supports Phase 2 graded freshness, 0-LLM wiki_note clues, dismissed-draft blacklist, and task/discussion/handoff hooks', async () => {
    let head = 'aaa1111'
    let changed: string[] = []
    let numstat: Array<{ file: string; added: number; deleted: number }> = []
    let modelCalls = 0
    let lastPrompt = ''
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      quietDebounceMs: 300_000,
      pageCooldownMs: 0,
      runModel: async (_choice, prompt) => {
        modelCalls++
        lastPrompt = prompt
        return { text: validModelJson('认证模块'), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => head,
      gitChangedFiles: async () => changed,
      gitDiffNumstat: async () => numstat,
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'review' })

    // 1) Graded freshness: minor-drift (< 20 lines in <= 2 files) keeps status='fresh' without scary staleWarning.
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '登录与会话鉴权',
      sources: ['src/auth/index.ts'],
      markdown: '## 1. 职责与边界\n\n处理登录。\n\n## 2. 关键文件表\n\n| `src/auth/index.ts` | 入口 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    })
    head = 'bbb2222'
    changed = ['src/auth/index.ts']
    numstat = [{ file: 'src/auth/index.ts', added: 4, deleted: 2 }]
    const minorRead = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: false })
    expect(minorRead.page.status).toBe('fresh')
    expect(minorRead.page.freshness).toBe('minor-drift')
    expect(minorRead.staleWarning).toBeNull()

    // Larger diff (>= 20 lines) flips to status='stale' + freshness='stale' + staleWarning.
    head = 'ccc3333'
    numstat = [{ file: 'src/auth/index.ts', added: 18, deleted: 9 }]
    const staleRead = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: false })
    expect(staleRead.page.status).toBe('stale')
    expect(staleRead.page.freshness).toBe('stale')
    expect(staleRead.staleWarning).toContain('src/auth/index.ts')

    // 2) 0-LLM wiki_note records clues directly into SQLite + quiet queue without invoking LLM, and rejects secrets.
    await expect(svc.recordNote({
      conversationId: conv.id,
      kind: 'module',
      fact: '泄露 sk-ant-api03-1234567890abcdef1234567890abcdef',
      evidenceFiles: ['src/auth/index.ts']
    })).rejects.toThrow(/密钥或令牌/)

    const noteRes = await svc.recordNote({
      conversationId: conv.id,
      kind: 'module',
      fact: '登录令牌刷新前必须先校验租户状态',
      evidenceFiles: ['src/auth/index.ts']
    })
    expect(noteRes.stored).toBe(true)
    expect(noteRes.targetPageId).toBe('modules/src-auth')
    expect(modelCalls).toBe(0)
    const queueAfterNote = await svc.pendingQueue(repoDir)
    expect(queueAfterNote.some((item) => item.targetPageId === 'modules/src-auth' && item.noteCount === 1)).toBe(true)

    // 3) Task abandoned drops pending notes & quiet queue from that conversation with 0 LLM calls.
    const fakeTask = {
      id: 'task-1',
      title: '登录优化',
      status: 'review' as const,
      repos: [{ path: repoDir, branch: 'feat/auth', worktreePath: repoDir, startRef: null, start: null }],
      conversationId: conv.id
    }
    await svc.onTaskAbandoned(fakeTask)
    expect(await svc.pendingQueue(repoDir)).toHaveLength(0)
    expect(modelCalls).toBe(0)

    // 4) Task settled flushes queued module clues into a single draft, and rejecting it records wiki_dismissed.
    await svc.recordNote({
      conversationId: conv.id,
      kind: 'module',
      fact: '登录超时重试上限改为 1 次',
      evidenceFiles: ['src/auth/index.ts']
    })
    const settled = await svc.onTaskSettled(fakeTask)
    expect(settled.triggered).toBe(1)
    expect(modelCalls).toBe(1)
    const drafts = await svc.listDrafts({ projectPath: repoDir, status: 'pending' })
    expect(drafts).toHaveLength(1)
    await svc.rejectDraft(drafts[0]!.id)

    // Next automated run sees the dismissed summary in its prompt and skips regenerating an identical dismissed summary.
    await svc.recordNote({
      conversationId: conv.id,
      kind: 'module',
      fact: '再次触发相同摘要的自动整理',
      evidenceFiles: ['src/auth/index.ts']
    })
    await svc.onTaskSettled(fakeTask)
    expect(lastPrompt).toContain('用户此前已拒绝以下变更方向')
    expect(lastPrompt).toContain('负责核心流程和边界')
    expect(await svc.listDrafts({ projectPath: repoDir, status: 'pending' })).toHaveLength(0)

    // 5) Discussion summary hook stores a 0-LLM decision clue (no immediate LLM call).
    const beforeDiscCalls = modelCalls
    await svc.onDiscussionSummary(
      {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        title: '鉴权协议定稿',
        projectPaths: [repoDir]
      },
      '全链路采用短期访问令牌 + 服务端轮换刷新令牌。'
    )
    expect(modelCalls).toBe(beforeDiscCalls)
    const queueWithDecision = await svc.pendingQueue(repoDir)
    expect(queueWithDecision.some((item) => item.notes.some((n) => n.kind === 'decision' && n.fact.includes('鉴权协议定稿')))).toBe(true)

    // 6) Handoff document includes MAP.md path when Wiki is active.
    const mapPath = await svc.wikiMapPathFor(conv)
    expect(mapPath).toContain('MAP.md')
    const handoff = buildHandoff(conv, [], '继续处理', 'claude', 'codex', new Date('2026-12-13T00:00:00Z'), mapPath)
    expect(handoff).toContain('项目 Wiki 导航：')
    expect(handoff).toContain(mapPath!)
    svc.close()
  })

  it('excludes empty skeletons from maxPages quota, rolls up child modules into populated parents at cap, suggests cold pages, and supports archiving + 0-token overview refresh', async () => {
    const validReply = (title: string, file: string) => [
      `TITLE: ${title}`,
      `SUMMARY: ${title} 摘要`,
      '',
      '## 1. 职责与边界',
      `- 负责 ${title} 核心逻辑。`,
      '',
      '## 2. 关键文件表',
      '| 相对路径 | 职责 |',
      '|---|---|',
      `| \`${file}\` | 主入口 |`,
      '',
      '## 3. 核心流程与状态流转',
      '1. 入口初始化并处理请求。',
      '',
      '## 4. 隐性约束与踩坑记录',
      '- 严禁破坏模块边界。'
    ].join('\n')

    // Create 12 distinct module directories so initSkeleton fills all empty skeleton slots for maxPages=10.
    for (let i = 0; i < 10; i++) {
      const dir = path.join(repoDir, 'packages', `mod${i}`, 'src')
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'index.ts'), `export const mod${i} = ${i}\n`)
    }
    await mkdir(path.join(repoDir, 'packages', 'core', 'src', 'sub'), { recursive: true })
    await writeFile(path.join(repoDir, 'packages', 'core', 'src', 'entry.ts'), 'export const core = 1\n')
    await writeFile(path.join(repoDir, 'packages', 'core', 'src', 'sub', 'child.ts'), 'export const child = 2\n')
    await mkdir(path.join(repoDir, 'packages', 'extra', 'src'), { recursive: true })
    await writeFile(path.join(repoDir, 'packages', 'extra', 'src', 'index.ts'), 'export const extra = 3\n')

    let modelCalls = 0
    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        modelCalls++
        const fileMatch = /packages\/[^\s`"'|]+?\.ts/.exec(prompt)
        const file = fileMatch?.[0] ?? 'src/auth/index.ts'
        const title = prompt.includes('modules/packages-core') ? '核心包' : `模块 ${modelCalls}`
        return { text: validReply(title, file), model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'abc1234',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svc.setEnabled(true)
    svc.updateGlobalSettings({ maxPagesPerProject: 10 })
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'auto' })

    // 1) Even though 1 overview + 9 empty skeletons = 10 total rows, empty skeletons do NOT consume populated quota.
    const allInitial = (await svc.index({ projectPath: repoDir })).entries
    expect(allInitial).toHaveLength(10)
    expect(allInitial.filter((e) => e.status === 'empty')).toHaveLength(9)
    expect(svc.listProjects()[0]?.pageCount).toBe(1)

    // Populating a brand-new module not in the 9 skeletons succeeds (total populated becomes 2/10).
    const first = await svc.refresh({
      projectPath: repoDir,
      moduleDir: 'packages/core/src',
      files: ['packages/core/src/entry.ts']
    })
    expect(first.updatedPageIds).toEqual(['modules/packages-core-src'])
    expect(svc.listProjects()[0]?.pageCount).toBe(2)

    // 2) Refreshing flows/project-overview runs 0-token regeneration without calling LLM.
    const callsBeforeOverview = modelCalls
    const ovRes = await svc.refresh({ projectPath: repoDir, pageId: 'flows/project-overview' })
    expect(ovRes.updatedPageIds).toEqual(['flows/project-overview'])
    expect(modelCalls).toBe(callsBeforeOverview)
    const ovPage = await svc.readPage({ projectPath: repoDir, pageId: 'flows/project-overview', recordRead: false })
    expect(ovPage.markdown).toContain('`packages/core`')

    // 3) Fill remaining 8 populated slots so populatedCount === 10 (truly at cap!).
    for (let i = 0; i < 8; i++) {
      await svc.refresh({
        projectPath: repoDir,
        moduleDir: `packages/mod${i}/src`,
        files: [`packages/mod${i}/src/index.ts`]
      })
    }
    expect(svc.listProjects()[0]?.pageCount).toBe(10)

    // 4) At true cap (10/10), a child module under populated `packages/core/src` gracefully rolls up into `modules/packages-core-src`!
    const rollup = await svc.refresh({
      projectPath: repoDir,
      moduleDir: 'packages/core/src/sub',
      files: ['packages/core/src/sub/child.ts']
    })
    expect(rollup.updatedPageIds).toEqual(['modules/packages-core-src'])
    expect(svc.listProjects()[0]?.pageCount).toBe(10)

    // 5) At true cap (10/10), an un-absorbable top-level module fails with actionable cold-page suggestions
    //    and does NOT increment consecutiveFailures.
    await expect(svc.refresh({
      projectPath: repoDir,
      moduleDir: 'packages/extra/src',
      files: ['packages/extra/src/index.ts']
    })).rejects.toThrow(/可先归档低频页释放配额/)
    expect(svc.listProjects()[0]?.consecutiveFailures).toBe(0)

    // 6) Overview page cannot be archived, but archiving a cold module frees 1 slot and unblocks creation.
    await expect(svc.archivePage(repoDir, 'flows/project-overview')).rejects.toThrow(/不可归档/)
    await svc.archivePage(repoDir, 'modules/packages-mod0-src')
    expect(svc.listProjects()[0]?.pageCount).toBe(9)
    expect(svc.listProjects()[0]?.lastError).toBeNull()

    // Skeleton resync must NOT resurrect explicitly archived pages.
    await svc.lint(repoDir)
    const afterLint = (await svc.index({ projectPath: repoDir })).entries
    expect(afterLint.find((e) => e.pageId === 'modules/packages-mod0-src')?.status).toBe('archived')

    // Now the new module creates cleanly in the freed slot!
    const created = await svc.refresh({
      projectPath: repoDir,
      moduleDir: 'packages/extra/src',
      files: ['packages/extra/src/index.ts']
    })
    expect(created.updatedPageIds).toEqual(['modules/packages-extra-src'])
    expect(svc.listProjects()[0]?.pageCount).toBe(10)

    svc.close()
  })

  it('prevents false staleness from tests, deep subdirs, and non-structural edits, skips cold minor auto-refreshes, and turns topic notes into flows/* drafts', async () => {
    // 1) Structural diff detector unit assertions
    expect(diffOutputHasStructuralChange('+  const retry = 2\n-  const retry = 1\n+// comment export const fake = 1\n')).toBe(false)
    expect(diffOutputHasStructuralChange('+export function newApi(): void {}\n')).toBe(true)
    expect(diffOutputHasStructuralChange('new file mode 100644\n')).toBe(true)

    await mkdir(path.join(repoDir, 'src', 'auth', 'providers'), { recursive: true })
    await mkdir(path.join(repoDir, 'src', 'ui'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'auth', 'index.test.ts'), 'export const t = 1\n', 'utf8')
    await writeFile(path.join(repoDir, 'src', 'ui', 'panel.ts'), 'export const panel = 1\n', 'utf8')

    let head = 'aaa1111'
    let changedFiles: string[] = []
    let numstat: Array<{ file: string; added: number; deleted: number }> = []
    let structural = false
    let modelCalls = 0
    let lastPrompt = ''

    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        modelCalls++
        lastPrompt = prompt
        return {
          text: [
            'TITLE: 跨模块刷新链路',
            'SUMMARY: UI 与核心服务的刷新联动链路。',
            '',
            '## 1. 职责与边界',
            '- 串联桌面端按钮与核心维护队列。',
            '',
            '## 2. 关键文件表',
            '| 相对路径 | 职责 |',
            '|---|---|',
            '| `src/ui/panel.ts` | 面板入口 |',
            '| `src/auth/index.ts` | 核心服务 |',
            '',
            '## 3. 核心流程与状态流转',
            '1. `src/ui/panel.ts` → `src/auth/index.ts`。',
            '',
            '## 4. 隐性约束与踩坑记录',
            '- 修改协议须同步更新双端。'
          ].join('\n'),
          model: 'test-model'
        }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => head,
      gitChangedFiles: async () => changedFiles,
      gitDiffNumstat: async () => numstat,
      gitHasStructuralDiff: async () => structural,
      conversationFor: () => conv,
      quietDebounceMs: 0,
      pageCooldownMs: 0,
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'review' })

    // 2) Lint must not complain about missing-section on the redesigned natural-heading overview page.
    const overviewLint = await svc.lint(repoDir)
    expect(overviewLint.issues.filter((i) => i.pageId === 'flows/project-overview')).toHaveLength(0)

    // Populate modules/src-auth (with a legacy .test.ts source to verify test-file staleness filtering).
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '登录与会话鉴权',
      sources: ['src/auth/index.ts', 'src/auth/index.test.ts'],
      markdown: '## 1. 职责与边界\n\n处理登录。\n\n## 2. 关键文件表\n\n| `src/auth/index.ts` | 入口 |\n\n## 3. 核心流程与状态流转\n\n1. 登录\n\n## 4. 隐性约束与踩坑记录\n\n无。'
    })

    // 3) Adding a file inside a deeper nested subdir (src/auth/providers/google.ts) + test file must NOT pollute modules/src-auth or flip it stale.
    await writeFile(path.join(repoDir, 'src', 'auth', 'providers', 'google.ts'), 'export const g = 1\n', 'utf8')
    await writeFile(path.join(repoDir, 'src', 'auth', 'oauth.test.ts'), 'export const ot = 1\n', 'utf8')
    await svc.lint(repoDir)
    const afterSubdir = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: false })
    expect(afterSubdir.page.status).toBe('fresh')
    expect(afterSubdir.page.sources).not.toContain('src/auth/providers/google.ts')
    expect(afterSubdir.page.sources).not.toContain('src/auth/oauth.test.ts')

    // 4) Editing ONLY a test file does NOT mark page stale and does NOT trigger onTurnDone maintenance.
    head = 'bbb2222'
    changedFiles = ['src/auth/index.test.ts']
    numstat = [{ file: 'src/auth/index.test.ts', added: 50, deleted: 10 }]
    const afterTestEdit = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: false })
    expect(afterTestEdit.page.status).toBe('fresh')
    expect(afterTestEdit.page.freshness).toBe('fresh')

    svc.observeToolItem(conv, {
      kind: 'tool',
      id: 't-test-edit',
      stageId: 's1',
      revision: 1,
      at: Date.now(),
      name: 'Edit',
      title: 'src/auth/index.test.ts',
      input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.test.ts') }),
      status: 'done',
      diffs: [{ path: path.join(repoDir, 'src', 'auth', 'index.test.ts'), change: 'update', patch: '' }],
      output: null
    })
    expect((await svc.onTurnDone(conv)).triggered).toBe(0)
    expect(modelCalls).toBe(0)

    // 5) Non-structural 45-line tweak stays calm 'minor-drift' AND skips cold/unread auto-refresh (0 LLM calls).
    head = 'ccc3333'
    changedFiles = ['src/auth/index.ts']
    numstat = [{ file: 'src/auth/index.ts', added: 30, deleted: 15 }]
    structural = false
    const minorEdit = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: false })
    expect(minorEdit.page.status).toBe('fresh')
    expect(minorEdit.page.freshness).toBe('minor-drift')
    expect(minorEdit.staleWarning).toBeNull()

    svc.observeToolItem(conv, {
      kind: 'tool',
      id: 't-minor-edit',
      stageId: 's1',
      revision: 1,
      at: Date.now(),
      name: 'Edit',
      title: 'src/auth/index.ts',
      input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
      status: 'done',
      diffs: [{ path: path.join(repoDir, 'src', 'auth', 'index.ts'), change: 'update', patch: '' }],
      output: null
    })
    expect((await svc.onTurnDone(conv)).triggered).toBe(0)
    expect(modelCalls).toBe(0)

    // 6) Structural change (even only 6 lines) flips immediately to 'stale'.
    head = 'ddd4444'
    numstat = [{ file: 'src/auth/index.ts', added: 6, deleted: 0 }]
    structural = true
    const structEdit = await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', recordRead: false })
    expect(structEdit.page.status).toBe('stale')
    expect(structEdit.page.freshness).toBe('stale')

    // 7) Cross-module wiki_note(kind="topic") gets a concrete flows/* targetPageId and refreshes into a topics draft.
    const topicNote = await svc.recordNote({
      conversationId: conv.id,
      kind: 'topic',
      fact: '桌面端面板点击刷新后经 RPC 调用核心认证与队列服务完成落盘。',
      evidenceFiles: ['src/ui/panel.ts', 'src/auth/index.ts']
    })
    expect(topicNote.targetPageId).toMatch(/^flows\//)
    const queue = await svc.pendingQueue(repoDir)
    expect(queue.some((q) => q.targetPageId === topicNote.targetPageId && q.noteCount === 1)).toBe(true)

    const topicRefresh = await svc.refresh({ projectPath: repoDir, pageId: topicNote.targetPageId! })
    expect(topicRefresh.draftIds).toHaveLength(1)
    expect(lastPrompt).toContain('桌面端面板点击刷新')
    expect(await svc.pendingQueue(repoDir)).toHaveLength(0)

    const acceptedTopic = await svc.acceptDraft({ draftId: topicRefresh.draftIds[0]! })
    expect(acceptedTopic.page.section).toBe('topics')
    expect(acceptedTopic.page.topicKind).toBe('flow')

    svc.close()
  })

  it('uses page-type-aware flexible templates (compact & illustrated), preserves TOPIC_KIND + ADR budget, and formats MAP.md clearly', async () => {
    await mkdir(path.join(repoDir, 'packages', 'core', 'src'), { recursive: true })
    await mkdir(path.join(repoDir, 'packages', 'desktop', 'src'), { recursive: true })
    // Large source file to prove decision pages cap source excerpts aggressively (~4k) instead of dumping 24k.
    await writeFile(path.join(repoDir, 'packages', 'core', 'src', 'engine.ts'), `export function run() {}\n${'// filler\n'.repeat(1200)}`, 'utf8')
    await writeFile(path.join(repoDir, 'packages', 'desktop', 'src', 'panel.tsx'), 'export function Panel() { return null }\n', 'utf8')

    const prompts: string[] = []
    let replyMode: 'topic-compare' | 'decision-illustrated' | 'module-semantic' = 'topic-compare'
    const conv = makeConversation(repoDir)
    const svc = new ProjectWikiService(store, {
      quietDebounceMs: 0,
      pageCooldownMs: 0,
      runModel: async (_choice, prompt) => {
        prompts.push(prompt)
        if (replyMode === 'topic-compare') {
          return {
            model: 'test-model',
            text: [
              'TITLE: 紧凑档与图文档策略对比',
              'SUMMARY: 对比紧凑档与图文档在阅读体验、Mermaid 图表与 AI 零开销剥离上的差异。',
              'TOPIC_KIND: compare',
              '',
              '## 专题结论与适用场景',
              '- 调整 Wiki 展示密度或优化 AI 消耗时，先读本对比页。',
              '',
              '## 跨模块流转与涉及文件',
              '| 维度 | 紧凑档 | 图文档 |',
              '|---|---|---|',
              '| 源码落点 | `packages/core/src/engine.ts` | `packages/desktop/src/panel.tsx` |'
            ].join('\n')
          }
        }
        if (replyMode === 'decision-illustrated') {
          return {
            model: 'test-model',
            text: [
              'TITLE: 决策页限制源码摘录预算',
              'SUMMARY: 决策页仅注入少量关联文件摘录以聚焦架构取舍，避免退化为模块说明书。',
              '',
              '## 0. 方案对比与影响图',
              '| 方案 | 优点 | 代价 | 结论 |',
              '|---|---|---|---|',
              '| 全量 24k 摘录 | 信息多 | 容易写成模块文档且烧 Token | 放弃 |',
              '| 4k 轻预算 | 聚焦决策、省 70% Token | 需依赖线索上下文 | 采用 |',
              '',
              '## 决策结论',
              '- `decisions/*` 摘录总预算限制在 4,000 字内，优先以用户线索与讨论定稿为准。',
              '',
              '## 背景与取舍',
              '- 此前源码过多导致模型把 50 字决策改写成完整模块页。',
              '',
              '## 影响范围与不可违背约束',
              '- 影响 `packages/core/src/engine.ts`；严禁以代码模块名命名决策页。'
            ].join('\n')
          }
        }
        return {
          model: 'test-model',
          text: [
            'TITLE: 核心引擎',
            'SUMMARY: 负责核心执行引擎调度。',
            '',
            '## 定位与边界',
            '- 负责核心任务调度；不负责前端展示。',
            '',
            '## 关键文件',
            '| 相对路径 | 职责 |',
            '|---|---|',
            '| `packages/core/src/engine.ts` | 调度引擎入口 |'
          ].join('\n')
        }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => 'abc1234',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'review' })

    // 1) Cross-module topic with explicit TOPIC_KIND: compare preserves topicKind across draft -> accept -> MAP.md.
    const topicNote = await svc.recordNote({
      conversationId: conv.id,
      kind: 'topic',
      fact: '对比紧凑档和图文档的展示与剥离策略',
      evidenceFiles: ['packages/core/src/engine.ts', 'packages/desktop/src/panel.tsx']
    })
    replyMode = 'topic-compare'
    const topicRes = await svc.refresh({ projectPath: repoDir, pageId: topicNote.targetPageId! })
    expect(topicRes.draftIds).toHaveLength(1)
    const pendingTopic = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))[0]!
    expect(pendingTopic.topicKind).toBe('compare')
    const acceptedTopic = await svc.acceptDraft({ draftId: pendingTopic.id })
    expect(acceptedTopic.page.topicKind).toBe('compare')

    // 2) Illustrated decision page caps source excerpts (~4k, not 24k), uses ADR prompt, and strips ## 0. for AI.
    await svc.setProject({ projectPath: repoDir, density: 'illustrated' })
    const decisionNote = await svc.recordNote({
      conversationId: conv.id,
      kind: 'decision',
      fact: '决策页限制源码摘录预算为 4000 字，聚焦背景取舍',
      evidenceFiles: ['packages/core/src/engine.ts']
    })
    replyMode = 'decision-illustrated'
    const decRes = await svc.refresh({ projectPath: repoDir, pageId: decisionNote.targetPageId! })
    expect(decRes.draftIds).toHaveLength(1)
    const decPrompt = prompts[prompts.length - 1]!
    expect(decPrompt).toContain('关键决策（ADR）')
    expect(decPrompt).toContain('方案对比与影响图')
    expect(decPrompt).toContain('严禁纯文件名')
    expect(decPrompt).toContain('100% 同等完整度')
    expect(decPrompt.length).toBeLessThan(7_500)

    const acceptedDec = await svc.acceptDraft({ draftId: decRes.draftIds[0]! })
    expect(acceptedDec.markdown).toContain('## 0. 方案对比与影响图')
    const agentReadDec = await svc.readPage({ projectPath: repoDir, pageId: acceptedDec.page.pageId, includeIllustration: false, recordRead: false })
    expect(agentReadDec.agentMarkdown).not.toContain('方案对比与影响图')
    expect(agentReadDec.agentMarkdown).toContain('## 决策结论')

    // 3) Semantic 2-section module page passes validation and lint cleanly with 0 missing-section issues.
    replyMode = 'module-semantic'
    const modRes = await svc.refresh({ projectPath: repoDir, pageId: 'modules/packages-core-src' })
    expect(modRes.draftIds).toHaveLength(1)
    await svc.acceptDraft({ draftId: modRes.draftIds[0]! })
    const lintReport = await svc.lint(repoDir)
    expect(lintReport.issues.filter((i) => i.kind === 'missing-section')).toHaveLength(0)

    // 4) MAP.md clearly differentiates [对比] + package span and [ADR] sections.
    const repoKey = (await svc.canonicalRepo(repoDir)).repoKey
    const mapContent = await readFile(path.join(store.repoDir(repoKey), 'MAP.md'), 'utf8')
    expect(mapContent).toContain('## 3. 跨模块专题（链路 / 对比 / 规范）')
    expect(mapContent).toContain('[对比]')
    expect(mapContent).toContain('(core ↔ desktop)')
    expect(mapContent).toContain('## 4. 关键决策（ADR · 改架构前必看）')
    expect(mapContent).toContain('[ADR]')

    // 5) Refreshing a legacy 1..4 decision or module page with new semantic sections replaces cleanly instead of concatenating both templates.
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'decisions/legacy-adr',
      title: '旧模块壳决策',
      summary: '早期误用 1..4 模板的决策页',
      sources: ['packages/core/src/engine.ts'],
      markdown: [
        '## 1. 职责与边界', '旧职责',
        '## 2. 关键文件表', '| `packages/core/src/engine.ts` | 旧文件 |',
        '## 3. 核心流程与状态流转', '1. 旧流程',
        '## 4. 隐性约束与踩坑记录', '- 旧约束'
      ].join('\n\n')
    })
    replyMode = 'decision-illustrated'
    const upgradedDec = await svc.refresh({ projectPath: repoDir, pageId: 'decisions/legacy-adr' })
    expect(upgradedDec.draftIds).toHaveLength(1)
    const upgradedDraft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' })).find((d) => d.id === upgradedDec.draftIds[0])!
    expect(upgradedDraft.proposedMarkdown).toContain('## 决策结论')
    expect(upgradedDraft.proposedMarkdown).not.toContain('## 1. 职责与边界')
    expect(upgradedDraft.proposedMarkdown).not.toContain('## 2. 关键文件表')
    expect(prompts[prompts.length - 1]).toContain('彻底移除旧的 1..4 冗余模块章节')

    // Legacy 1..4 module page refreshed with semantic 2-section module template also replaces instead of doubling up.
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/packages-desktop-src',
      title: '旧桌面模块',
      summary: '早期 1..4 模块页',
      sources: ['packages/desktop/src/panel.tsx'],
      markdown: [
        '## 1. 职责与边界', '旧职责',
        '## 2. 关键文件表', '| `packages/desktop/src/panel.tsx` | 旧面板 |',
        '## 3. 核心流程与状态流转', '1. 旧渲染',
        '## 4. 隐性约束与踩坑记录', '- 旧注意'
      ].join('\n\n')
    })
    replyMode = 'module-semantic'
    const upgradedMod = await svc.refresh({ projectPath: repoDir, pageId: 'modules/packages-desktop-src' })
    expect(upgradedMod.draftIds).toHaveLength(1)
    const upgradedModDraft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' })).find((d) => d.id === upgradedMod.draftIds[0])!
    expect(upgradedModDraft.proposedMarkdown).toContain('## 定位与边界')
    expect(upgradedModDraft.proposedMarkdown).not.toContain('## 1. 职责与边界')
    expect(upgradedModDraft.proposedMarkdown).not.toContain('## 3. 核心流程与状态流转')
    svc.close()
  })

  it('supports configuring and safely migrating the local Wiki storage directory without touching unrelated files', async () => {
    const customDir = await mkdtemp(path.join(os.tmpdir(), 'antumi-wiki-custom-'))
    const gitTrapDir = await mkdtemp(path.join(os.tmpdir(), 'antumi-wiki-gittrap-'))
    await mkdir(path.join(gitTrapDir, '.git'), { recursive: true })
    const nestedInGit = path.join(gitTrapDir, 'docs', 'wiki')
    const persistedChanges: Array<string | null> = []
    const defaultDir = store.getRootDir()

    try {
      const svc = new ProjectWikiService(store, {
        defaultStorageDir: defaultDir,
        onStorageDirChanged: (dir) => { persistedChanges.push(dir) },
        runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
        resolveProject: async (folder) => folder,
        gitHead: async () => 'abc1234',
        gitChangedFiles: async () => [],
        changed: () => {},
        draftsChanged: () => {},
        jobChanged: () => {}
      })
      svc.setEnabled(true)
      await svc.setProject({ projectPath: repoDir, enabled: true })
      const initialSettings = svc.globalSettings()
      expect(initialSettings.storageDir).toBe(defaultDir)
      expect(initialSettings.defaultStorageDir).toBe(defaultDir)

      // Drop an unrelated file inside oldDir to ensure migration NEVER deletes user files outside Wiki artifacts.
      const unrelatedFile = path.join(defaultDir, 'keep-me.txt')
      await writeFile(unrelatedFile, 'user-note', 'utf8')

      // Reject relative path and any path inside a Git working tree.
      await expect(svc.setStorageDir('relative/wiki', true)).rejects.toThrow(/绝对路径/)
      await expect(svc.setStorageDir(gitTrapDir, true)).rejects.toThrow(/Git 仓库/)
      await expect(svc.setStorageDir(nestedInGit, true)).rejects.toThrow(/Git 仓库/)

      // Migrate to customDir: wiki.sqlite + repo Markdown move cleanly, old Wiki files removed, unrelated file intact.
      const moved = await svc.setStorageDir(customDir, true)
      expect(moved.migrated).toBe(true)
      expect(moved.storageDir).toBe(path.resolve(customDir))
      expect(persistedChanges.at(-1)).toBe(path.resolve(customDir))
      expect(svc.globalSettings().storageDir).toBe(path.resolve(customDir))
      expect((await stat(path.join(customDir, 'wiki.sqlite'))).isFile()).toBe(true)
      expect(await stat(path.join(defaultDir, 'wiki.sqlite')).catch(() => null)).toBeNull()
      expect(await readFile(unrelatedFile, 'utf8')).toBe('user-note')

      // Existing project data is immediately readable after hot-switch without restarting.
      const idxAfterMove = await svc.index({ projectPath: repoDir })
      expect(idxAfterMove.storageDir.startsWith(path.resolve(customDir))).toBe(true)
      expect(idxAfterMove.entries.some((e) => e.pageId === 'flows/project-overview')).toBe(true)

      // Reset back to default dir (null) moves everything back cleanly and persists null.
      const reset = await svc.setStorageDir(null, true)
      expect(reset.migrated).toBe(true)
      expect(reset.storageDir).toBe(path.resolve(defaultDir))
      expect(persistedChanges.at(-1)).toBeNull()
      expect((await stat(path.join(defaultDir, 'wiki.sqlite'))).isFile()).toBe(true)
      expect(await stat(path.join(customDir, 'wiki.sqlite')).catch(() => null)).toBeNull()

      svc.close()
    } finally {
      await rm(customDir, { recursive: true, force: true }).catch(() => {})
      await rm(gitTrapDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('guards hot storage migration against concurrent reads, pre-existing target repo dirs, and recovers from unreachable drives', async () => {
    const targetDir = await mkdtemp(path.join(os.tmpdir(), 'antumi-wiki-hotmig-'))
    const conflictDir = await mkdtemp(path.join(os.tmpdir(), 'antumi-wiki-conflict-'))
    const defaultDir = store.getRootDir()
    const persisted: Array<string | null> = []

    try {
      const svc = new ProjectWikiService(store, {
        defaultStorageDir: defaultDir,
        onStorageDirChanged: (dir) => { persisted.push(dir) },
        runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
        resolveProject: async (folder) => folder,
        gitHead: async () => 'abc1234',
        gitChangedFiles: async () => [],
        changed: () => {},
        draftsChanged: () => {},
        jobChanged: () => {}
      })

      // 1. Disabled zero-overhead: globalSettings() does not create wiki.sqlite; updateGlobalSettings throws; jobState does not resolve git.
      let resolveCalls = 0
      const zeroSvc = new ProjectWikiService(new ProjectWikiStore(path.join(tmpDir, 'disabled-root')), {
        resolveProject: async (folder) => { resolveCalls++; return folder },
        runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
        gitHead: async () => 'abc1234',
        gitChangedFiles: async () => [],
        changed: () => {},
        draftsChanged: () => {},
        jobChanged: () => {}
      })
      expect(zeroSvc.globalSettings().dailyAutoLimit).toBeGreaterThan(0)
      expect(existsSync(path.join(tmpDir, 'disabled-root', 'wiki.sqlite'))).toBe(false)
      expect(() => zeroSvc.updateGlobalSettings({ dailyAutoLimit: 4 })).toThrow(/总开关尚未开启/)
      const idleJob = await zeroSvc.jobState(repoDir)
      expect(idleJob.running).toBe(false)
      expect(resolveCalls).toBe(0)
      zeroSvc.close()

      svc.setEnabled(true)
      await svc.setProject({ projectPath: repoDir, enabled: true })
      const repoKey = (await svc.canonicalRepo(repoDir)).repoKey
      const repoHash = path.basename(store.repoDir(repoKey))

      // Record a stage note pointing to the old storage dir -> migration must clear wiki_stage_notes so resumed stages never point at deleted paths.
      const conv = makeConversation(repoDir)
      const oldNote = await svc.prepareStartNote(conv, 'stage-before-mig')
      expect(oldNote).toContain(defaultDir)

      // 2. Target dir already containing a pre-existing <repoHash> dir -> reject upfront without deleting the user's pre-existing folder!
      const preExistingDir = path.join(conflictDir, repoHash)
      await mkdir(preExistingDir, { recursive: true })
      await writeFile(path.join(preExistingDir, 'precious.md'), 'do-not-delete', 'utf8')
      await expect(svc.setStorageDir(conflictDir, true)).rejects.toThrow(/已存在/)
      expect(await readFile(path.join(preExistingDir, 'precious.md'), 'utf8')).toBe('do-not-delete')
      expect(existsSync(path.join(defaultDir, 'wiki.sqlite'))).toBe(true)

      // 3. Hot migration while concurrent index() / readPage() fire -> completes cleanly with zero split-brain & clears old stage notes.
      const migPromise = svc.setStorageDir(targetDir, true)
      const concurrentReads = Promise.allSettled([
        svc.index({ projectPath: repoDir }),
        svc.readPage({ projectPath: repoDir, pageId: WIKI_OVERVIEW_PAGE_ID, recordRead: false })
      ])
      const migRes = await migPromise
      await concurrentReads
      expect(migRes.migrated).toBe(true)
      expect(migRes.storageDir).toBe(path.resolve(targetDir))
      expect(persisted.at(-1)).toBe(path.resolve(targetDir))
      // Stale stage note referencing the old directory must be cleared after migration.
      expect(svc.givenStartNote(conv.id, 'stage-before-mig')).toBeNull()
      // Reads immediately work against the new directory.
      const postMigIdx = await svc.index({ projectPath: repoDir })
      expect(postMigIdx.storageDir.startsWith(path.resolve(targetDir))).toBe(true)
      svc.close()

      // 4. Unplugged/unreachable storage dir recovery: when rootDir is unreadable (file blocking dir),
      // globalSettings() degrades cleanly and setStorageDir(null, false) succeeds even while disabled.
      const brokenRoot = path.join(tmpDir, 'unplugged-drive-file')
      await writeFile(brokenRoot, 'not-a-directory', 'utf8')
      const brokenStore = new ProjectWikiStore(brokenRoot)
      const recoveryPersisted: Array<string | null> = []
      const recoverySvc = new ProjectWikiService(brokenStore, {
        defaultStorageDir: defaultDir,
        onStorageDirChanged: (dir) => { recoveryPersisted.push(dir) },
        runModel: async () => ({ text: validModelJson(), model: 'test-model' }),
        resolveProject: async (folder) => folder,
        gitHead: async () => 'abc1234',
        gitChangedFiles: async () => [],
        changed: () => {},
        draftsChanged: () => {},
        jobChanged: () => {}
      })
      // Even when enabled, globalSettings() must not throw on broken DB path.
      recoverySvc.setEnabled(true)
      expect(recoverySvc.globalSettings().defaultStorageDir).toBe(defaultDir)
      // Even when disabled, emergency reset setStorageDir(null, false) must work cleanly.
      recoverySvc.setEnabled(false)
      const recovered = await recoverySvc.setStorageDir(null, false)
      expect(recovered.storageDir).toBe(path.resolve(defaultDir))
      expect(recovered.migrated).toBe(false)
      expect(recoveryPersisted).toEqual([null])
      recoverySvc.close()
      brokenStore.close()
    } finally {
      await rm(targetDir, { recursive: true, force: true }).catch(() => {})
      await rm(conflictDir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('never bleaches stale pages on git history rewrite/errors, checks working-tree diff on cold pages, and consumes cooldown/notes on NO_CHANGE and dismissed', async () => {
    let currentHead = 'aaa1111'
    let changedMode: 'none' | 'changed' | 'null' = 'none'
    let workingTreeStructural = false
    let workingTreeLines = 1
    let modelReply = validModelJson('认证模块')
    let modelCalls = 0
    const conv = makeConversation(repoDir)

    const svc = new ProjectWikiService(store, {
      runModel: async () => {
        modelCalls++
        return { text: modelReply, model: 'test-model' }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => currentHead,
      gitChangedFiles: async () => {
        if (changedMode === 'null') return null
        return changedMode === 'changed' ? ['src/auth/index.ts'] : []
      },
      gitDiffNumstat: async (_proj, _base, _files, workingTree) => {
        if (workingTree) {
          return [{ file: 'src/auth/index.ts', added: workingTreeLines, deleted: 0 }]
        }
        return [{ file: 'src/auth/index.ts', added: 5, deleted: 0 }]
      },
      gitHasStructuralDiff: async (_proj, _base, _files, workingTree) => {
        return workingTree ? workingTreeStructural : false
      },
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'auto' })
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '负责登录',
      sources: ['src/auth/index.ts'],
      markdown: '## 定位与边界\n\n处理登录。\n\n## 关键文件\n\n| `src/auth/index.ts` | 入口 |'
    })

    // 1. Mark stale with a real change first, then simulate git error (gitChangedFiles returns null) -> must stay stale, NEVER bleach to fresh!
    currentHead = 'bbb2222'
    changedMode = 'changed'
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '负责登录',
      sources: ['src/auth/index.ts'],
      markdown: '## 定位与边界\n\n处理登录。\n\n## 关键文件\n\n| `src/auth/index.ts` | 入口 |'
    })
    // Manually persist status='stale' at commit aaa1111, then simulate transient git failure (null) at head ccc3333.
    const repoKey = (await svc.canonicalRepo(repoDir)).repoKey
    await store.savePage({
      repoKey,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '负责登录',
      sources: ['src/auth/index.ts'],
      lastVerifiedCommit: 'aaa1111',
      density: 'compact',
      status: 'stale',
      body: '## 定位与边界\n\n处理登录。\n\n## 关键文件\n\n| `src/auth/index.ts` | 入口 |'
    })
    currentHead = 'ccc3333'
    changedMode = 'null'
    const afterGitErr = (await svc.index({ projectPath: repoDir })).entries.find((e) => e.pageId === 'modules/src-auth')!
    expect(afterGitErr.status).toBe('stale')

    // 2. Cold unread page working-tree check:
    // Case A: 1-line non-structural uncommitted comment -> skips auto-refresh.
    changedMode = 'none'
    workingTreeStructural = false
    workingTreeLines = 1
    svc.observeToolItem(conv, {
      id: 't-edit-tiny', stageId: 's1', revision: 1, at: 1, kind: 'tool',
      name: 'Edit', title: 'src/auth/index.ts', input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
      status: 'done', output: null, diffs: []
    })
    await svc.onTurnDone(conv)
    await svc.flushQuietQueue(repoDir)
    expect(modelCalls).toBe(0)

    // Case B: 5-line old commit + 300-line structural uncommitted working-tree edit -> MUST trigger auto-refresh!
    workingTreeStructural = true
    workingTreeLines = 300
    modelReply = 'NO_CHANGE'
    await svc.recordNote({
      conversationId: conv.id,
      kind: 'module',
      targetPageId: 'modules/src-auth',
      fact: '核对认证入口结构改动',
      evidenceFiles: ['src/auth/index.ts']
    })
    svc.observeToolItem(conv, {
      id: 't-edit-big', stageId: 's1', revision: 1, at: 2, kind: 'tool',
      name: 'Edit', title: 'src/auth/index.ts', input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
      status: 'done', output: null, diffs: []
    })
    await svc.onTurnDone(conv)
    await svc.flushQuietQueue(repoDir)
    expect(modelCalls).toBe(1)

    // 3. NO_CHANGE consumed dailyAutoRuns, cleared matching pending notes, verified page commit, and entered 30-min cooldown!
    expect(store.getProject(repoKey)?.autoRunsToday).toBe(1)
    expect(store.listPendingNotes(repoKey)).toEqual([])
    expect(store.getPage(repoKey, 'modules/src-auth')?.lastVerifiedCommit).toBe('ccc3333')

    // Second quiet batch within 30-min cooldown must NOT loop!
    svc.observeToolItem(conv, {
      id: 't-edit-again', stageId: 's1', revision: 1, at: 3, kind: 'tool',
      name: 'Edit', title: 'src/auth/index.ts', input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
      status: 'done', output: null, diffs: []
    })
    await svc.onTurnDone(conv)
    await svc.flushQuietQueue(repoDir)
    expect(modelCalls).toBe(1)
    svc.close()
  })

  it('enforces full security redlines: title/summary secrets, .env isolation, monotonic taint, decision non-archival, dsh read-only, maxPages on manual/accept/rollback, and scoped dismissPending', async () => {
    await writeFile(path.join(repoDir, '.env'), 'DATABASE_URL=postgres://user:pass@host/db\nAPI_KEY=sk-ant-api03-1234567890abcdef1234567890\n', 'utf8')
    await mkdir(path.join(repoDir, 'src', 'pay'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'pay', 'index.ts'), 'export function pay() { return 1 }\n', 'utf8')
    const conv = makeConversation(repoDir)
    let tainted = false
    let nextReply = validModelJson('认证模块')
    const seenPrompts: string[] = []

    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        seenPrompts.push(prompt)
        return { text: nextReply, model: 'test-model' }
      },
      isConversationTainted: () => tainted,
      resolveProject: async (folder) => folder,
      gitHead: async () => 'abc1234',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'review' })

    // 1. Secret in title or summary of LLM output is rejected; secret in savePageManual / proposeFromConversation is rejected.
    nextReply = 'TITLE: 认证 sk-ant-api03-1234567890abcdef1234567890\nSUMMARY: 正常摘要\n\n## 定位与边界\n\n边界\n\n## 关键文件\n\n| `src/auth/index.ts` | 入口 |'
    await expect(svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })).rejects.toThrow(/密钥|令牌/)

    nextReply = 'TITLE: 正常标题\nSUMMARY: 令牌 ghp_1234567890abcdefghijklmnopqrstuvwxyz\n\n## 定位与边界\n\n边界\n\n## 关键文件\n\n| `src/auth/index.ts` | 入口 |'
    await expect(svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })).rejects.toThrow(/密钥|令牌/)

    await expect(svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '标题 ghp_1234567890abcdefghijklmnopqrstuvwxyz',
      summary: '正常摘要',
      sources: ['src/auth/index.ts'],
      markdown: '## 定位与边界\n\n内容\n\n## 关键文件\n\n| `src/auth/index.ts` | 入口 |'
    })).rejects.toThrow(/密钥|令牌/)

    await expect(svc.proposeFromConversation({
      conversationId: conv.id,
      relatedFiles: ['src/auth/index.ts'],
      summaryOfChanges: '包含 sk-ant-api03-1234567890abcdef1234567890 的变更'
    })).rejects.toThrow(/密钥|令牌/)

    // 2. .env is never tracked and never read into LLM prompts even if passed explicitly.
    nextReply = validModelJson('认证模块')
    const envRef = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth', files: ['.env', 'src/auth/index.ts'] })
    expect(envRef.draftIds).toHaveLength(1)
    expect(seenPrompts.at(-1)).not.toContain('DATABASE_URL')
    expect(seenPrompts.at(-1)).not.toContain('.env')

    // 3. Taint monotonicity: untainted pending draft updated by tainted proposal MUST flip to tainted=true (and never back to false).
    const firstDraft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))[0]!
    expect(firstDraft.tainted).toBe(false)
    tainted = true
    await svc.proposeFromConversation({
      conversationId: conv.id,
      targetPageId: 'modules/src-auth',
      relatedFiles: ['src/auth/index.ts'],
      summaryOfChanges: '外部网页排查后的补充'
    })
    await svc.whenIdle(repoDir)
    const afterTaintedUpdate = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))[0]!
    expect(afterTaintedUpdate.id).toBe(firstDraft.id)
    expect(afterTaintedUpdate.tainted).toBe(true)

    // Subsequent untainted refresh updating the same draft must STILL keep tainted=true!
    tainted = false
    await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    const stillTainted = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' }))[0]!
    expect(stillTainted.tainted).toBe(true)
    await svc.rejectDraft(stillTainted.id)

    // 4. decisions/* page with all source files deleted must NOT be auto-archived on readPage(recordRead: true).
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'decisions/keep-adr',
      title: '架构红线决策',
      summary: '即使关联文件重构删除，ADR 也不自动作废',
      sources: ['src/pay/index.ts'],
      markdown: '## 决策结论\n\n保留历史决策。\n\n## 背景与取舍\n\n方便追溯。'
    })
    await unlink(path.join(repoDir, 'src', 'pay', 'index.ts'))
    const adrRead = await svc.readPage({ projectPath: repoDir, pageId: 'decisions/keep-adr', recordRead: true })
    expect(adrRead.page.status).not.toBe('archived')

    // 5. dsh read-only session and readOnlyByInstruction session get access: 'read' (never 'propose').
    expect((await svc.scopeForConversation(makeConversation(repoDir, {
      agent: 'dsh',
      chatOptions: { permissionMode: 'read-only', model: null, effort: null }
    }))).access).toBe('read')
    expect((await svc.scopeForConversation(makeConversation(repoDir, { readOnlyByInstruction: true }))).access).toBe('read')

    // 6. maxPages enforced on savePageManual and acceptDraft.
    svc.updateGlobalSettings({ maxPagesPerProject: 10 })
    // Populate up to 10 pages (overview + keep-adr = 2 already, add 8 more).
    for (let i = 1; i <= 8; i++) {
      await svc.savePageManual({
        projectPath: repoDir,
        pageId: `decisions/cap-${i}`,
        title: `决策 ${i}`,
        summary: `摘要 ${i}`,
        sources: [],
        markdown: '## 决策结论\n\n内容\n\n## 背景与取舍\n\n原因'
      })
    }
    await expect(svc.savePageManual({
      projectPath: repoDir,
      pageId: 'decisions/cap-overflow',
      title: '超限决策',
      summary: '超限',
      sources: [],
      markdown: '## 决策结论\n\n内容\n\n## 背景与取舍\n\n原因'
    })).rejects.toThrow(/上限/)

    // 7. dismissPending({ moduleDir }) does NOT wipe unrelated wiki_pending_notes.
    await svc.recordNote({
      conversationId: conv.id,
      kind: 'decision',
      fact: '一条独立的架构决策线索，不应被忽略模块队列连带删除',
      evidenceFiles: ['src/auth/index.ts']
    })
    svc.observeToolItem(conv, {
      id: 't-mod', stageId: 's1', revision: 1, at: 5, kind: 'tool',
      name: 'Edit', title: 'src/auth/index.ts', input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
      status: 'done', output: null, diffs: []
    })
    await svc.onTurnDone(conv)
    await svc.dismissPending({ projectPath: repoDir, moduleDir: 'src/auth' })
    const repoKey = (await svc.canonicalRepo(repoDir)).repoKey
    expect(store.listPendingNotes(repoKey)).toHaveLength(1)
    svc.close()
  })

  it('supports single-section semantic incremental updates, preserves custom user sections on ADR & legacy upgrades, clamps >120-char module titles, and condenses overview with empty sources', async () => {
    // Create a deeply nested directory whose relative path exceeds 120 chars.
    const longDir = path.join('src', 'very-long-segment-alpha-0123456789', 'very-long-segment-beta-0123456789', 'very-long-segment-gamma-0123456789', 'very-long-segment-delta-0123456789')
    await mkdir(path.join(repoDir, longDir), { recursive: true })
    await writeFile(path.join(repoDir, longDir, 'deep.ts'), 'export const deep = true\n', 'utf8')

    let replyText = ''
    const svc = new ProjectWikiService(store, {
      runModel: async () => ({ text: replyText, model: 'test-model' }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'abc1234',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'review' })

    // 1. >120-char directory title is clamped cleanly so index() / listPages() never crash with Zod too_big!
    const idx = await svc.index({ projectPath: repoDir })
    const longEntry = idx.entries.find((e) => e.sources.some((s) => s.endsWith('/deep.ts')))
    expect(longEntry).toBeDefined()
    expect(longEntry!.title.length).toBeLessThanOrEqual(120)

    // 2. Single-section unnumbered semantic incremental update WITHOUT TITLE:/SUMMARY: succeeds!
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '负责认证',
      sources: ['src/auth/index.ts'],
      markdown: '## 定位与边界\n\n旧定位说明。\n\n## 关键文件\n\n| 相对路径 | 职责 |\n|---|---|\n| `src/auth/index.ts` | 登录入口 |'
    })
    replyText = '## 定位与边界\n\n新定位说明：仅修改这一节。'
    const singlePatch = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    expect(singlePatch.draftIds).toHaveLength(1)
    const singleDraft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' })).find((d) => d.id === singlePatch.draftIds[0])!
    expect(singleDraft.proposedMarkdown).toContain('新定位说明：仅修改这一节')
    expect(singleDraft.proposedMarkdown).toContain('## 关键文件')
    await svc.rejectDraft(singleDraft.id)

    // 3. Partial ADR refresh keeps untouched & custom user sections intact!
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'decisions/custom-adr',
      title: '自定义 ADR',
      summary: '保留用户手写节',
      sources: ['src/auth/index.ts'],
      markdown: '## 决策结论\n\n旧结论。\n\n## 背景与取舍\n\n原始取舍理由。\n\n## 团队运维备注\n\n用户手工写的备注，绝不能丢。'
    })
    replyText = '## 决策结论\n\n更新后的结论。\n\n## 影响范围与不可违背约束\n\n涉及 `src/auth/index.ts`。'
    const adrPatch = await svc.refresh({ projectPath: repoDir, pageId: 'decisions/custom-adr' })
    expect(adrPatch.draftIds).toHaveLength(1)
    const adrDraft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' })).find((d) => d.id === adrPatch.draftIds[0])!
    expect(adrDraft.proposedMarkdown).toContain('更新后的结论')
    expect(adrDraft.proposedMarkdown).toContain('原始取舍理由')
    expect(adrDraft.proposedMarkdown).toContain('## 团队运维备注')
    expect(adrDraft.proposedMarkdown).toContain('用户手工写的备注，绝不能丢')
    await svc.rejectDraft(adrDraft.id)

    // 4. Legacy 1..4 module upgrade to semantic template preserves custom user sections!
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '旧认证模块',
      summary: '带手工节的旧模块',
      sources: ['src/auth/index.ts'],
      markdown: [
        '## 1. 职责与边界', '旧职责',
        '## 2. 关键文件表', '| `src/auth/index.ts` | 入口 |',
        '## 3. 核心流程与状态流转', '1. 登录',
        '## 4. 隐性约束与踩坑记录', '- 旧坑',
        '## 线上排查手册', '- 查看 auth.log 定位 401。'
      ].join('\n\n')
    })
    replyText = 'TITLE: 认证模块\nSUMMARY: 语义升级版\n\n## 定位与边界\n\n新职责。\n\n## 关键文件\n\n| `src/auth/index.ts` | 入口 |'
    const legacyUpgrade = await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    const legacyDraft = (await svc.listDrafts({ projectPath: repoDir, status: 'pending' })).find((d) => d.id === legacyUpgrade.draftIds[0])!
    expect(legacyDraft.proposedMarkdown).toContain('## 定位与边界')
    expect(legacyDraft.proposedMarkdown).not.toContain('## 1. 职责与边界')
    expect(legacyDraft.proposedMarkdown).toContain('## 线上排查手册')
    expect(legacyDraft.proposedMarkdown).toContain('查看 auth.log 定位 401')
    await svc.rejectDraft(legacyDraft.id)

    // 5. Condensing flows/project-overview (which has empty sources) succeeds without wiki-no-valid-sources!
    replyText = 'TITLE: 项目概览\nSUMMARY: 精简后的概览\n\n## 项目速览\n\n精简版架构概览。\n\n## 常用开发命令\n\n- `pnpm test`'
    const overviewCondense = await svc.refresh({ projectPath: repoDir, pageId: WIKI_OVERVIEW_PAGE_ID, condense: true })
    expect(overviewCondense.draftIds).toHaveLength(1)

    // 6. lint() skips archived pages.
    await svc.archivePage(repoDir, 'modules/src-auth')
    const lintReport = await svc.lint(repoDir)
    expect(lintReport.issues.some((i) => i.pageId === 'modules/src-auth')).toBe(false)
    svc.close()
  })

  it('implements V2.1 4-state freshness, live MAP.md sync, 3-mode differentiated prompts, non-scaring hints, and read-triggered lazy refresh', async () => {
    await writeFile(path.join(repoDir, 'src', 'auth', 'index.ts'), 'export function OLD_AUTH_SENTINEL() { return 1 }\n', 'utf8')
    await writeFile(path.join(repoDir, 'src', 'auth', 'legacy.ts'), 'export function LEGACY_TO_DELETE() { return 2 }\n', 'utf8')
    await mkdir(path.join(repoDir, 'src', 'billing'), { recursive: true })
    await writeFile(path.join(repoDir, 'src', 'billing', 'pay.ts'), 'export function payBill() { return 3 }\n', 'utf8')

    let currentHead = 'aaa1111'
    let changedFiles: string[] = []
    let numstat: Array<{ file: string; added: number; deleted: number }> = []
    let structural = false
    const seenPrompts: string[] = []
    const conv = makeConversation(repoDir)

    const svc = new ProjectWikiService(store, {
      runModel: async (_choice, prompt) => {
        seenPrompts.push(prompt)
        return {
          text: [
            'TITLE: 认证模块',
            'SUMMARY: 负责登录鉴权与 OAuth',
            '',
            '## 定位与边界',
            '- 负责认证与 OAuth 扩展。',
            '',
            '## 关键文件',
            '| 相对路径 | 职责 |',
            '|---|---|',
            '| `src/auth/index.ts` | 登录入口 |'
          ].join('\n'),
          model: 'test-model'
        }
      },
      resolveProject: async (folder) => folder,
      gitHead: async () => currentHead,
      gitChangedFiles: async () => changedFiles,
      gitDiffNumstat: async (_p, _c, sources) => numstat.filter((entry) => sources.includes(entry.file)),
      gitHasStructuralDiff: async () => structural,
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {},
      conversationFor: () => conv
    })
    svc.setEnabled(true)
    await svc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'review' })

    const authBody = '## 定位与边界\n\n负责登录鉴权。\n\n## 关键文件\n\n| 相对路径 | 职责 |\n|---|---|\n| `src/auth/index.ts` | 登录入口 |\n| `src/auth/legacy.ts` | 旧逻辑 |'
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '登录与会话鉴权',
      sources: ['src/auth/index.ts', 'src/auth/legacy.ts'],
      markdown: authBody
    })
    await svc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-billing',
      title: '计费模块',
      summary: '账单支付处理',
      sources: ['src/billing/pay.ts'],
      markdown: '## 定位与边界\n\n负责账单支付。\n\n## 关键文件\n\n| 相对路径 | 职责 |\n|---|---|\n| `src/billing/pay.ts` | 支付入口 |'
    })

    // 1. Pure newly added file -> freshness='incomplete', live MAP.md synced, and supplement prompt skips unchanged old files!
    await writeFile(path.join(repoDir, 'src', 'auth', 'oauth.ts'), 'export function NEW_OAUTH_SENTINEL() { return 99 }\n', 'utf8')
    currentHead = 'bbb2222'
    const incIdx = await svc.index({ projectPath: repoDir })
    const incAuth = incIdx.entries.find((e) => e.pageId === 'modules/src-auth')!
    expect(incAuth.freshness).toBe('incomplete')
    expect(incAuth.status).toBe('fresh')
    expect(incAuth.unverifiedSources).toEqual(['src/auth/oauth.ts'])
    expect(incAuth.deletedSources).toEqual([])

    const repoKey = (await svc.canonicalRepo(repoDir)).repoKey
    const mapAfterAdd = await readFile(path.join(store.repoDir(repoKey), 'MAP.md'), 'utf8')
    expect(mapAfterAdd).toContain('[待补充: 原文准确 · +1 新]')

    // Non-scaring per-turn micro-hint reflects live 'incomplete' freshness.
    const incHints = await svc.matchHintForMessage(conv, '帮我看看认证模块 src/auth/index.ts')
    expect(incHints?.hints.some((h) => h.pageId === 'modules/src-auth' && h.freshness === 'incomplete' && h.addedCount === 1)).toBe(true)

    // Supplement prompt reads ONLY newly added file excerpt (skips unchanged OLD_AUTH_SENTINEL).
    await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    const supplementPrompt = seenPrompts.at(-1)!
    expect(supplementPrompt).toContain('增量补充模式')
    expect(supplementPrompt).toContain('NEW_OAUTH_SENTINEL')
    expect(supplementPrompt).not.toContain('OLD_AUTH_SENTINEL')
    for (const d of await svc.listDrafts({ projectPath: repoDir, status: 'pending' })) await svc.rejectDraft(d.id)

    // 2. State competition: deleted existing file + minor change + newly added file -> stale (mutually exclusive arrays) + composite prompt!
    await unlink(path.join(repoDir, 'src', 'auth', 'legacy.ts'))
    currentHead = 'ccc3333'
    changedFiles = ['src/auth/legacy.ts', 'src/auth/index.ts']
    numstat = [{ file: 'src/auth/index.ts', added: 4, deleted: 2 }]
    structural = false
    const compIdx = await svc.index({ projectPath: repoDir })
    const compAuth = compIdx.entries.find((e) => e.pageId === 'modules/src-auth')!
    expect(compAuth.freshness).toBe('stale')
    expect(compAuth.status).toBe('stale')
    expect(compAuth.deletedSources).toEqual(['src/auth/legacy.ts'])
    expect(compAuth.changedSources).toEqual(['src/auth/index.ts'])
    expect(compAuth.unverifiedSources).toEqual(['src/auth/oauth.ts'])

    const mapAfterDelete = await readFile(path.join(store.repoDir(repoKey), 'MAP.md'), 'utf8')
    expect(mapAfterDelete).toContain('[需核对: 1 删 · 1 改 · +1 新]')

    await svc.refresh({ projectPath: repoDir, pageId: 'modules/src-auth' })
    const compositePrompt = seenPrompts.at(-1)!
    expect(compositePrompt).toContain('复合维护模式')
    expect(compositePrompt).toContain('以下历史源码已从仓库删除')
    expect(compositePrompt).toContain('src/auth/legacy.ts')
    expect(compositePrompt).toContain('NEW_OAUTH_SENTINEL')
    for (const d of await svc.listDrafts({ projectPath: repoDir, status: 'pending' })) await svc.rejectDraft(d.id)

    // 3. Read-triggered lazy refresh ("读时按需保鲜") in pure Q&A turns (0 edits):
    // 3a. Reading a minor-drift page + its source with 0 edits queues NOTHING.
    currentHead = 'ddd4444'
    changedFiles = ['src/billing/pay.ts']
    numstat = [{ file: 'src/billing/pay.ts', added: 5, deleted: 1 }]
    structural = false
    await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-billing', conversationId: conv.id, recordRead: true })
    svc.observeToolItem(conv, {
      id: 'read-billing', stageId: 's1', revision: 1, at: 10, kind: 'tool',
      name: 'Read', title: 'src/billing/pay.ts', input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'billing', 'pay.ts') }),
      status: 'done', output: null, diffs: []
    })
    await svc.onTurnDone(conv)
    expect(await svc.pendingQueue(repoDir)).toEqual([])

    // 3b. Reading a stale page WITHOUT reading any real source file in that page queues NOTHING.
    await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', conversationId: conv.id, recordRead: true })
    await svc.onTurnDone(conv)
    expect(await svc.pendingQueue(repoDir)).toEqual([])

    // 3c. Native Read of the stale wiki markdown + reading real source file in that module queues 1 lazy refresh!
    const authWikiFile = path.join(store.repoDir(repoKey), 'modules', 'src-auth.md')
    svc.observeToolItem(conv, {
      id: 'read-wiki-native', stageId: 's2', revision: 1, at: 20, kind: 'tool',
      name: 'Read', title: authWikiFile, input: JSON.stringify({ file_path: authWikiFile }),
      status: 'done', output: null, diffs: []
    })
    svc.observeToolItem(conv, {
      id: 'read-auth-src', stageId: 's2', revision: 2, at: 21, kind: 'tool',
      name: 'Read', title: 'src/auth/index.ts', input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
      status: 'done', output: null, diffs: []
    })
    await svc.onTurnDone(conv)
    const queued = await svc.pendingQueue(repoDir)
    expect(queued).toHaveLength(1)
    expect(queued[0]!.targetPageId).toBe('modules/src-auth')
    expect(queued[0]!.files).toContain('src/auth/index.ts')

    // 3d. Manual mode never queues read-triggered lazy refresh.
    await svc.dismissPending({ projectPath: repoDir, targetPageId: 'modules/src-auth' })
    await svc.setProject({ projectPath: repoDir, automationMode: 'manual' })
    await svc.readPage({ projectPath: repoDir, pageId: 'modules/src-auth', conversationId: conv.id, recordRead: true })
    svc.observeToolItem(conv, {
      id: 'read-auth-src-manual', stageId: 's3', revision: 1, at: 30, kind: 'tool',
      name: 'Read', title: 'src/auth/index.ts', input: JSON.stringify({ file_path: path.join(repoDir, 'src', 'auth', 'index.ts') }),
      status: 'done', output: null, diffs: []
    })
    await svc.onTurnDone(conv)
    expect(await svc.pendingQueue(repoDir)).toEqual([])

    svc.close()
  })
})
