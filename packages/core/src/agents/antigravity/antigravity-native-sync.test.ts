import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentStore } from '../../attachment-store'
import { AgentAccountStore } from '../../agent-accounts'
import { ConversationService } from '../../conversation-service'
import { ConversationStore } from '../../conversation-store'
import { fakeChatDaemon } from '../../fake-chat-agent'
import { ProjectRegistry } from '../../project-registry'
import { TaskStore } from '../../task-store'
import { antigravityAccounts } from './antigravity-account'
import { antigravity } from './antigravity-adapter'
import { backendDataDir, setAntigravityRuntimeMode } from './antigravity-backend'
import {
  nativeAntigravityDataDir,
  removeSyncedAntigravitySession,
  syncAntigravitySessionToNative
} from './antigravity-native-sync'
import { antigravityTranscripts, discoverAntigravitySessionRoots } from './antigravity-transcripts'

function protoField(field: number, value: string | Uint8Array): Buffer {
  const body = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value)
  const varint = (num: number): number[] => {
    const out: number[] = []
    let rem = num
    do {
      out.push((rem & 127) | (rem > 127 ? 128 : 0))
      rem >>>= 7
    } while (rem > 0)
    return out
  }
  return Buffer.concat([Buffer.from([...varint((field << 3) | 2), ...varint(body.length)]), body])
}

async function createTrajectoryDb(
  dbFile: string,
  options: { prompt: string; genMeta?: string; cwd?: string; keepOpen?: boolean }
): Promise<DatabaseSync> {
  await mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `)
  db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(
    0,
    14,
    3,
    protoField(19, protoField(1, options.prompt))
  )
  if (options.genMeta) {
    const buf = Buffer.from(options.genMeta)
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, buf, buf.length)
  }
  if (options.cwd) {
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      protoField(1, protoField(2, pathToFileURL(options.cwd).href))
    )
  }
  if (!options.keepOpen) db.close()
  return db
}

describe('Antigravity native data directory compatibility (#219)', () => {
  let root: string
  let geminiHome: string
  let antumiHome: string

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'antumi-agy-native-sync-')))
    geminiHome = path.join(root, 'gemini')
    antumiHome = path.join(root, 'antumi')
    vi.stubEnv('GEMINI_HOME', geminiHome)
    vi.stubEnv('ANTUMI_HOME', antumiHome)
    setAntigravityRuntimeMode('agy-cli')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    setAntigravityRuntimeMode('managed-acp')
    await rm(root, { recursive: true, force: true })
  })

  it('consolidates live WAL frames, transcripts, annotations, subagents, and summaries into ~/.gemini/antigravity', async () => {
    const accountHome = path.join(antumiHome, 'agent-accounts', 'antigravity', 'work')
    await mkdir(nativeAntigravityDataDir(), { recursive: true })
    await writeFile(path.join(nativeAntigravityDataDir(), 'antigravity_state.pbtxt'), 'native-ide-state')
    await antigravityAccounts.prepare(accountHome)
    // Native IDE data directory stays private and is never symlinked into added accounts.
    await expect(readFile(path.join(accountHome, 'antigravity', 'antigravity_state.pbtxt'))).rejects.toMatchObject({ code: 'ENOENT' })

    const projectDir = path.join(root, 'project-alpha')
    const sourceDir = backendDataDir('agy-cli', accountHome)
    const parentId = 'parent-session-001'
    const childId = 'subagent-session-002'

    // Keep writer open in WAL mode to simulate an active agy acp process right after turn completion.
    const openWriter = await createTrajectoryDb(path.join(sourceDir, 'conversations', `${parentId}.db`), {
      prompt: 'Audit token telemetry compatibility',
      genMeta: 'tokens:input=1200,output=340',
      cwd: projectDir,
      keepOpen: true
    })
    await createTrajectoryDb(path.join(sourceDir, 'conversations', `${childId}.db`), {
      prompt: 'Inspect scanner protobuf schema',
      genMeta: 'tokens:input=500,output=120',
      cwd: projectDir
    })

    const logsDir = path.join(sourceDir, 'brain', parentId, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })
    await writeFile(path.join(logsDir, 'transcript.jsonl'), '{"type":"PLANNER_RESPONSE","input_tokens":1200}\n')
    await writeFile(path.join(logsDir, 'transcript_full.jsonl'), '{"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":1200,"output_tokens":340}\n')
    // User scratch files outside .system_generated are not duplicated.
    await mkdir(path.join(sourceDir, 'brain', parentId, 'scratch'), { recursive: true })
    await writeFile(path.join(sourceDir, 'brain', parentId, 'scratch', 'large.bin'), 'scratch-only')

    await mkdir(path.join(sourceDir, 'annotations'), { recursive: true })
    await writeFile(path.join(sourceDir, 'annotations', `${parentId}.pbtxt`), 'title:"Telemetry Audit"\n')

    const srcSummaryDb = new DatabaseSync(path.join(sourceDir, 'conversation_summaries.db'))
    srcSummaryDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        battle_id text NOT NULL DEFAULT "",
        winning_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false,
        last_user_input_time datetime NOT NULL,
        last_user_input_step_index integer NOT NULL DEFAULT -1,
        app_data_dir text NOT NULL DEFAULT "",
        raw_summary blob,
        group_id text NOT NULL DEFAULT ""
      )
    `)
    srcSummaryDb.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, last_user_input_time, app_data_dir)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(parentId, '', 'Audit token telemetry compatibility', 4, '2026-12-05T06:00:00Z', '[]', '2026-12-05T05:59:00Z', 'antigravity')
    srcSummaryDb.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, agent_name, parent_conversation_id, nesting_depth, last_user_input_time, app_data_dir)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(childId, 'Subagent Research', 'Inspect scanner protobuf schema', 2, '2026-12-05T06:00:30Z', JSON.stringify([pathToFileURL(projectDir).href]), 'research', parentId, 1, '2026-12-05T06:00:10Z', 'antigravity')
    srcSummaryDb.close()

    try {
      await syncAntigravitySessionToNative({ sessionId: parentId, backend: 'agy-cli', home: accountHome, cwd: projectDir })
      // Second turn on the same session updates WAL and transcript_full incrementally.
      const turn2Meta = Buffer.from('tokens:input=2400,output=680')
      openWriter.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 15, 3, protoField(20, protoField(1, 'Completed audit')))
      openWriter.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, turn2Meta, turn2Meta.length)
      await writeFile(
        path.join(logsDir, 'transcript_full.jsonl'),
        '{"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":1200,"output_tokens":340}\n{"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":2400,"output_tokens":680}\n'
      )
      await syncAntigravitySessionToNative({ sessionId: parentId, backend: 'agy-cli', home: accountHome, cwd: projectDir })
    } finally {
      openWriter.close()
    }

    const nativeDir = nativeAntigravityDataDir()
    const syncedParentDb = path.join(nativeDir, 'conversations', `${parentId}.db`)
    const syncedTranscriptFull = path.join(nativeDir, 'brain', parentId, '.system_generated', 'logs', 'transcript_full.jsonl')

    // Real regular files inside nativeDir (required by CC Switch's canonicalize().starts_with(root) check).
    expect((await realpath(syncedParentDb)).startsWith(await realpath(nativeDir))).toBe(true)
    expect((await realpath(syncedTranscriptFull)).startsWith(await realpath(nativeDir))).toBe(true)
    expect(await readFile(syncedTranscriptFull, 'utf8')).toContain('"input_tokens":2400')
    await expect(readFile(path.join(nativeDir, 'brain', parentId, 'scratch', 'large.bin'))).rejects.toMatchObject({ code: 'ENOENT' })

    // Verify WAL-only data from both turns was consolidated into a standalone SQLite DB with no WAL sidecar needed.
    await expect(readFile(`${syncedParentDb}-wal`)).rejects.toMatchObject({ code: 'ENOENT' })
    const checkDb = new DatabaseSync(syncedParentDb, { readOnly: true })
    try {
      const gen = checkDb.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      if (!(gen?.data instanceof Uint8Array)) throw new Error('missing gen_metadata blob')
      expect(Buffer.from(gen.data).toString('utf8')).toBe('tokens:input=1200,output=340')
      const gen2 = checkDb.prepare('SELECT data FROM gen_metadata WHERE idx = 2').get()
      if (!(gen2?.data instanceof Uint8Array)) throw new Error('missing second turn gen_metadata blob')
      expect(Buffer.from(gen2.data).toString('utf8')).toBe('tokens:input=2400,output=680')
    } finally {
      checkDb.close()
    }

    // Verify native conversation_summaries.db holds both parent and subagent with enriched title & workspace URI.
    const sumDb = new DatabaseSync(path.join(nativeDir, 'conversation_summaries.db'), { readOnly: true })
    try {
      const rows = sumDb.prepare('SELECT conversation_id, title, workspace_uris, parent_conversation_id, agent_name, nesting_depth, app_data_dir FROM conversation_summaries ORDER BY conversation_id').all()
      expect(rows).toEqual([
        expect.objectContaining({
          conversation_id: parentId,
          title: 'Telemetry Audit',
          workspace_uris: JSON.stringify([pathToFileURL(projectDir).href]),
          parent_conversation_id: '',
          app_data_dir: 'antigravity'
        }),
        expect.objectContaining({
          conversation_id: childId,
          title: 'Subagent Research',
          parent_conversation_id: parentId,
          agent_name: 'research',
          nesting_depth: 1,
          app_data_dir: 'antigravity'
        })
      ])
    } finally {
      sumDb.close()
    }

    // Antumi's own transcript discovery does not duplicate sessions or lose per-account attribution.
    const roots = await discoverAntigravitySessionRoots()
    expect(roots).not.toContain(path.join(nativeDir, 'conversations'))
    const scanned = await antigravityTranscripts().scan()
    expect(scanned.filter((entry) => entry.sessionId === parentId)).toHaveLength(1)
    expect(scanned.find((entry) => entry.sessionId === parentId)).toMatchObject({ backend: 'agy-cli', account: 'work' })
  })

  it('never overwrites native AGY sessions, blocks cross-account collisions, and skips empty catalog probes', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const nativeId = 'native-user-session'
    await createTrajectoryDb(path.join(nativeDir, 'conversations', `${nativeId}.db`), {
      prompt: 'Native IDE prompt',
      genMeta: 'native-tokens'
    })
    const beforeNative = await readFile(path.join(nativeDir, 'conversations', `${nativeId}.db`))

    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-b')

    // Attempt to sync same sessionId as an existing native session: native file stays untouched.
    await createTrajectoryDb(path.join(backendDataDir('agy-cli', accountA), 'conversations', `${nativeId}.db`), {
      prompt: 'Colliding Antumi prompt',
      genMeta: 'antumi-tokens'
    })
    await syncAntigravitySessionToNative({ sessionId: nativeId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readFile(path.join(nativeDir, 'conversations', `${nativeId}.db`))).toEqual(beforeNative)

    // Attempt to remove native session via Antumi cleanup: native file stays untouched.
    await removeSyncedAntigravitySession(nativeId, 'agy-cli', accountA)
    expect(await readFile(path.join(nativeDir, 'conversations', `${nativeId}.db`))).toEqual(beforeNative)

    // Cross-account collision guard: Account B cannot overwrite a session owned by Account A.
    const sharedId = 'acct-a-session'
    await createTrajectoryDb(path.join(backendDataDir('agy-cli', accountA), 'conversations', `${sharedId}.db`), {
      prompt: 'Account A work',
      genMeta: 'acct-a-tokens'
    })
    await syncAntigravitySessionToNative({ sessionId: sharedId, backend: 'agy-cli', home: accountA, cwd: root })

    await createTrajectoryDb(path.join(backendDataDir('agy-cli', accountB), 'conversations', `${sharedId}.db`), {
      prompt: 'Account B collision',
      genMeta: 'acct-b-tokens'
    })
    await syncAntigravitySessionToNative({ sessionId: sharedId, backend: 'agy-cli', home: accountB, cwd: root })
    await removeSyncedAntigravitySession(sharedId, 'agy-cli', accountB)

    const verifyA = new DatabaseSync(path.join(nativeDir, 'conversations', `${sharedId}.db`), { readOnly: true })
    try {
      const row = verifyA.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      if (!(row?.data instanceof Uint8Array)) throw new Error('missing gen_metadata blob')
      expect(Buffer.from(row.data).toString('utf8')).toBe('acct-a-tokens')
    } finally {
      verifyA.close()
    }

    // Empty 0-step probe DBs are never synced, and owner cleanup removes Antumi-synced quick sessions cleanly.
    const probeId = 'empty-catalog-probe'
    await mkdir(path.join(backendDataDir('agy-cli', accountA), 'conversations'), { recursive: true })
    const emptyDb = new DatabaseSync(path.join(backendDataDir('agy-cli', accountA), 'conversations', `${probeId}.db`))
    emptyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB)')
    emptyDb.close()
    await syncAntigravitySessionToNative({ sessionId: probeId, backend: 'agy-cli', home: accountA, cwd: root })
    await expect(readFile(path.join(nativeDir, 'conversations', `${probeId}.db`))).rejects.toMatchObject({ code: 'ENOENT' })

    await antigravity.driverQuick?.cleanup(sharedId, { backend: 'agy-cli', home: accountA })
    await expect(readFile(path.join(nativeDir, 'conversations', `${sharedId}.db`))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('preserves compatibility data across account switch, logout, account removal, and ConversationService reconcile while excluding third-party providers', async () => {
    const workHome = path.join(antumiHome, 'agent-accounts', 'antigravity', 'work')
    await antigravityAccounts.prepare(workHome)

    // Managed-acp session on default account synthesizes summary metadata when source summary DB is absent.
    const managedId = 'managed-default-001'
    await createTrajectoryDb(path.join(backendDataDir('managed-acp'), 'conversations', `${managedId}.db`), {
      prompt: 'Managed ACP session',
      genMeta: 'managed-tokens'
    })
    await writeFile(path.join(backendDataDir('managed-acp'), 'conversations', `${managedId}.meta`), JSON.stringify({ cwd: root }))

    // Added account session synced automatically during beforeRemove before archiving.
    const removedSessionId = 'removed-account-001'
    await createTrajectoryDb(path.join(backendDataDir('agy-cli', workHome), 'conversations', `${removedSessionId}.db`), {
      prompt: 'Work account session before remove',
      genMeta: 'work-tokens',
      cwd: root
    })

    // Logout on work account clears only credentials, keeping session data intact.
    const logout = await antigravityAccounts.authCommand?.('logout', workHome)
    if (!logout) throw new Error('missing logout command')
    await promisify(execFile)(logout.command, logout.args, { env: { ...process.env, ...logout.env } })

    await antigravityAccounts.beforeRemove?.(workHome)
    expect(await readdir(path.join(nativeAntigravityDataDir(), 'conversations'))).toContain(`${removedSessionId}.db`)

    // ConversationService reconcile syncs default account stages and skips third-party Gemini relay stages.
    const dbFile = path.join(root, 'antumi.db')
    const tasks = new TaskStore(dbFile)
    const store = new ConversationStore(dbFile)
    const projects = new ProjectRegistry(dbFile)
    const attachments = new AttachmentStore(path.join(root, 'attachments'))
    await mkdir(path.join(root, 'attachments'), { recursive: true })
    const daemon = fakeChatDaemon()
    const accounts = new AgentAccountStore(path.join(root, 'accounts.json'), path.join(antumiHome, 'agent-accounts'), {
      signIn: vi.fn(),
      waitForExit: async () => 0,
      accountChanged: () => {},
      changed: () => {}
    })
    await accounts.load()
    const service = new ConversationService(store, daemon, path.join(root, 'sessions'), () => {}, projects, attachments)
    service.setAccounts(accounts)

    try {
      const convDefault = store.create('antigravity', root, [root], randomUUID())
      const stageDefault = store.startStage(convDefault.id, 'antigravity', managedId, 0, randomUUID(), false, null, 'default', 'managed-acp')
      store.endStage(stageDefault.id, 0)

      const providerId = 'relay-session-ignored'
      await createTrajectoryDb(path.join(backendDataDir('agy-cli'), 'conversations', `${providerId}.db`), {
        prompt: 'Provider relay session',
        genMeta: 'provider-tokens',
        cwd: root
      })
      const convProvider = store.create('antigravity', root, [root], randomUUID())
      const stageProvider = store.startStage(
        convProvider.id,
        'antigravity',
        providerId,
        0,
        randomUUID(),
        false,
        {
          providerId: 'custom-gemini',
          name: 'Custom Gemini',
          wire: 'gemini',
          baseUrl: 'https://example.com/v1beta',
          anthropic: null,
          key: 'provider-key',
          models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1000000, maxOutput: 65536, efforts: [], images: true }],
          defaultModel: 'gemini-2.5-pro',
          smallModel: 'gemini-2.5-pro'
        },
        null,
        'agy-cli'
      )
      store.endStage(stageProvider.id, 0)

      await service.reconcile([])

      const syncedConvs = await readdir(path.join(nativeAntigravityDataDir(), 'conversations'))
      expect(syncedConvs).toContain(`${managedId}.db`)
      expect(syncedConvs).not.toContain(`${providerId}.db`)
    } finally {
      projects.close()
      store.close()
      tasks.close()
    }
  })
})
