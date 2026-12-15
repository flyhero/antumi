import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { claudeEditDenials, claudeReadRules } from '../agents/claude/claude-command'
import { AttachmentStore } from '../attachment-store'
import { ConversationService } from '../conversation-service'
import { ConversationStore } from '../conversation-store'
import { fakeChatDaemon, forgetTestChats } from '../fake-chat-agent'
import { ProjectRegistry } from '../project-registry'
import { TaskStore } from '../task-store'
import { ProjectWikiService } from './wiki-service'
import { ProjectWikiStore } from './wiki-store'

describe('ProjectWiki ConversationService host integration', () => {
  let root: string
  let repoDir: string
  let wikiRoot: string
  let tasks: TaskStore
  let store: ConversationStore
  let projects: ProjectRegistry
  let daemon: ReturnType<typeof fakeChatDaemon>
  let wikiStore: ProjectWikiStore
  let wikiSvc: ProjectWikiService
  let service: ConversationService
  const services: ConversationService[] = []

  function serve(wiki: ProjectWikiService | null = wikiSvc): ConversationService {
    const attachmentsDir = path.join(root, 'attachments')
    mkdirSync(attachmentsDir, { recursive: true })
    const next = new ConversationService(
      store,
      daemon,
      path.join(root, 'sessions'),
      () => {},
      projects,
      new AttachmentStore(attachmentsDir),
      null,
      path.join(root, 'worktrees')
    )
    if (wiki) next.setProjectWiki(wiki)
    services.push(next)
    daemon.deliver = (event) => {
      if (event.event === 'data') next.handleData(event)
      else if (event.event === 'exit') next.handleExit(event.sessionId, event.exitCode)
      else next.handleStderr(event.sessionId, event.data)
    }
    return next
  }

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-wiki-host-'))
    const database = path.join(root, 'antumi.db')
    repoDir = path.join(root, 'repo')
    wikiRoot = path.join(root, 'wikis')
    mkdirSync(path.join(repoDir, 'src', 'auth'), { recursive: true })
    writeFileSync(path.join(repoDir, 'src', 'auth', 'index.ts'), 'export function login() { return true }\n', 'utf8')
    tasks = new TaskStore(database)
    store = new ConversationStore(database)
    projects = new ProjectRegistry(database)
    daemon = fakeChatDaemon()
    wikiStore = new ProjectWikiStore(wikiRoot)
    wikiSvc = new ProjectWikiService(wikiStore, {
      runModel: async () => ({
        text: 'TITLE: 认证模块\nSUMMARY: 登录校验\n\n## 定位与边界\n\n处理认证。\n\n## 关键文件\n\n| `src/auth/index.ts` | 登录入口 |',
        model: 'test-model'
      }),
      resolveProject: async (folder) => folder,
      gitHead: async () => 'abc1234',
      gitChangedFiles: async () => [],
      changed: () => {},
      draftsChanged: () => {},
      jobChanged: () => {}
    })
    wikiSvc.setEnabled(true)
    await wikiSvc.setProject({ projectPath: repoDir, enabled: true, automationMode: 'manual' })
    await wikiSvc.savePageManual({
      projectPath: repoDir,
      pageId: 'modules/src-auth',
      title: '认证模块',
      summary: '负责登录与令牌校验逻辑',
      sources: ['src/auth/index.ts'],
      markdown: '## 定位与边界\n\n处理认证。\n\n## 关键文件\n\n| `src/auth/index.ts` | 登录入口 |'
    })
    service = serve()
  })

  afterEach(() => {
    services.splice(0).forEach(forgetTestChats)
    wikiSvc.close()
    wikiStore.close()
    projects.close()
    store.close()
    tasks.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('mounts wikiDir as read-only reference for claude, omits wikiDir for dsh in bypass mode, and preserves pre-Wiki stage prompt cache on resume', async () => {
    const repoKey = (await wikiSvc.canonicalRepo(repoDir)).repoKey
    const wikiDir = wikiStore.repoDir(repoKey)

    // 1. Claude session mounts wikiDir as read-only reference (allowed Read, denied Edit, never --add-dir).
    const claudeChat = await service.create('claude', [repoDir])
    await service.send(claudeChat.id, '你好', [])
    const claudeSpawn = daemon.spawns[0]!
    const allowedIdx = claudeSpawn.args.indexOf('--allowedTools')
    const disallowedIdx = claudeSpawn.args.indexOf('--disallowedTools')
    expect(allowedIdx).toBeGreaterThan(-1)
    expect(disallowedIdx).toBeGreaterThan(-1)
    expect(claudeSpawn.args[allowedIdx + 1]).toContain(claudeReadRules([`${wikiDir}/**`])[0]!)
    expect(claudeSpawn.args[disallowedIdx + 1]).toContain(claudeEditDenials([wikiDir])[0]!)
    expect(claudeSpawn.args).not.toContain(wikiDir)

    // 2. DSH in bypass mode (`bypassWithReferences === false`) omits wikiDir so it stays in bypass and uses MCP wiki tools instead.
    const dshChat = await service.create('dsh', [repoDir], true, { permissionMode: 'bypass', deferStart: true })
    const dshNote = await wikiSvc.prepareStartNote(dshChat, 'dsh-stage', { allowWikiDir: false })
    expect(dshNote).toContain('wiki_index')
    expect(dshNote).not.toContain(wikiDir)
    expect(dshNote).not.toContain('MAP.md')

    // 3. Resuming a stage that started before Wiki was enabled freezes startNote to null instead of breaking Prompt Cache.
    const preWikiNote = await wikiSvc.prepareStartNote(claudeChat, 'stage-after-wiki', { resumedStageId: 'stage-before-wiki' })
    expect(preWikiNote).toBeNull()
    expect(wikiSvc.givenStartNote(claudeChat.id, 'stage-after-wiki')).toBeNull()
  })

  it('copies wiki_hint_sent on fork so forked chats do not repeat already-sent micro-hints', async () => {
    const conv = await service.create('claude', [repoDir])
    await service.send(conv.id, '帮我排查一下认证模块的登录令牌校验问题', [])
    await new Promise((r) => setTimeout(r, 30))

    // Confirm hint was sent on the original conversation.
    const matchedAgain = await wikiSvc.matchHintForMessage(conv, '继续排查认证模块的登录令牌校验问题')
    expect(matchedAgain).toBeNull()

    // Fork at the first assistant reply -> wiki_hint_sent must carry over to the forked conversation.
    const stage = service.stages(conv.id).at(-1)!
    const items = service.chatPage(conv.id)
    const replyItem = items.items.find((item) => item.kind === 'assistant')!
    expect(replyItem).toBeDefined()
    const forked = await service.fork(conv.id, stage.id, replyItem.id)
    const matchedAfterFork = await wikiSvc.matchHintForMessage(forked, '继续排查认证模块的登录令牌校验问题')
    expect(matchedAfterFork).toBeNull()
  })

  it('does not double-count native wiki reads or re-trigger onTurnDone when reconcile replays history after a core restart', async () => {
    const repoKey = (await wikiSvc.canonicalRepo(repoDir)).repoKey
    const mapPath = path.join(wikiStore.repoDir(repoKey), 'MAP.md')
    let turnDoneCalls = 0
    const origOnTurnDone = wikiSvc.onTurnDone.bind(wikiSvc)
    wikiSvc.onTurnDone = async (conversation) => {
      turnDoneCalls++
      return origOnTurnDone(conversation)
    }

    daemon.reply = (sessionId, text) => {
      daemon.emit(sessionId, {
        type: 'assistant',
        uuid: `u-${text}`,
        message: {
          id: `m-${text}`,
          content: [
            { type: 'tool_use', id: 'tool-read-map', name: 'Read', input: { file_path: mapPath } }
          ]
        },
        parent_tool_use_id: null
      })
      daemon.emit(sessionId, {
        type: 'user',
        uuid: `ur-${text}`,
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-read-map', content: '# MAP', is_error: false }
          ]
        },
        parent_tool_use_id: null
      })
      daemon.emit(sessionId, {
        type: 'assistant',
        uuid: `ua-${text}`,
        message: { id: `ma-${text}`, content: [{ type: 'text', text: 'done' }] },
        parent_tool_use_id: null
      })
      daemon.emit(sessionId, {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
        terminal_reason: 'completed',
        duration_ms: 5
      })
    }

    const conv = await service.create('claude', [repoDir])
    await service.send(conv.id, '查一下架构', [])
    await new Promise((r) => setTimeout(r, 30))

    const beforeRestartIdx = await wikiSvc.index({ projectPath: repoDir })
    expect(beforeRestartIdx.indexReadCount).toBe(1)
    expect(turnDoneCalls).toBe(1)

    // Simulate a Core restart: create a brand-new ConversationService sharing the same store & live daemon session, then reconcile().
    const restarted = serve(wikiSvc)
    await restarted.reconcile((await daemon.request('list', {})).sessions)
    await new Promise((r) => setTimeout(r, 30))

    const afterRestartIdx = await wikiSvc.index({ projectPath: repoDir })
    expect(afterRestartIdx.indexReadCount).toBe(1)
    expect(turnDoneCalls).toBe(1)
  })
})
