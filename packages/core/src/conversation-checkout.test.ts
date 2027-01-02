import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { AttachmentStore } from './attachment-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { fakeChatDaemon, forgetTestChats } from './fake-chat-agent'
import { ProjectRegistry } from './project-registry'
import { TaskStore } from './task-store'
import { WorktreeRoots } from './worktree-roots'

it('refuses to launch a prepared conversation in a replacement after core restarts', async () => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-restart-')))
  const source = path.join(home, 'app')
  const git = (...args: string[]) => execFileSync('git', ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
  const db = path.join(home, 'core.db')
  const open = () => {
    const tasks = new TaskStore(db)
    const store = new ConversationStore(db)
    const projects = new ProjectRegistry(db)
    const roots = new WorktreeRoots(path.join(home, 'worktrees'), { checkouts: tasks.checkouts })
    const daemon = fakeChatDaemon()
    const chats = new ConversationService(store, daemon, path.join(home, 'sessions'), () => {}, projects,
      new AttachmentStore(path.join(home, 'attachments')), null, roots)
    return { chats, daemon, close: () => {
      forgetTestChats(chats)
      projects.close()
      store.close()
      tasks.close()
    } }
  }
  try {
    mkdirSync(source)
    git('init', '-q', '-b', 'main')
    git('commit', '--allow-empty', '-qm', 'initial')
    const first = open()
    const chat = await first.chats.create('claude', [source], false, { worktree: true, deferStart: true }).finally(first.close)
    git('worktree', 'remove', chat.workspacePath)
    git('worktree', 'add', '-q', chat.workspacePath, `antumi/${chat.id.slice(0, 8)}`)
    const file = path.join(chat.workspacePath, 'draft')
    writeFileSync(file, 'mine')
    const restored = open()
    try {
      await expect(restored.chats.continue(chat.id)).rejects.toMatchObject({ reason: 'worktree-unsafe' })
      expect(restored.daemon.spawns).toHaveLength(0)
      expect(existsSync(file)).toBe(true)
    } finally { restored.close() }
  } finally { rmSync(home, { recursive: true, force: true }) }
})
