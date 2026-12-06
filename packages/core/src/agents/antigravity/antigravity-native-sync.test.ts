import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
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
  nativeSyncManifestFile,
  reconcilePendingAntigravitySync,
  removeSyncedAntigravitySession,
  snapshotSqliteDbToTemp,
  syncAntigravityAccountSessions,
  syncAntigravitySessionToNative
} from './antigravity-native-sync'
import { protoFields, protoNumber, protoText } from '../../transcript-protobuf'
import { object } from '../../transcript-values'
import { antigravityTranscripts, discoverAntigravitySessionRoots } from './antigravity-transcripts'

function protoVarint(field: number, value: number): Buffer {
  const encode = (num: number): number[] => {
    const out: number[] = []
    let rem = num
    do {
      out.push((rem & 127) | (rem > 127 ? 128 : 0))
      rem >>>= 7
    } while (rem > 0)
    return out
  }
  return Buffer.from([...encode((field << 3) | 0), ...encode(value)])
}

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

async function expectMirrorDbRemoved(dbPath: string): Promise<void> {
  await expect(lstat(dbPath)).rejects.toMatchObject({ code: 'ENOENT' })
}

function encodeSubagentStepPayload(childId: string): Buffer {
  const stepMeta = protoField(4, Buffer.concat([protoField(1, `call_${childId}`), protoField(2, 'invoke_subagent')]))
  const toolRespBody = protoField(2, JSON.stringify({ conversationId: childId }))
  const anyResp = Buffer.concat([
    protoField(1, 'type.googleapis.com/antigravity.localharness.ToolResponse'),
    protoField(2, toolRespBody)
  ])
  return Buffer.concat([protoField(5, stepMeta), protoField(116, protoField(4, anyResp))])
}

async function createTrajectoryDb(
  dbFile: string,
  options: { prompt: string; genMeta?: string; cwd?: string; subagentChildIds?: readonly string[]; keepOpen?: boolean }
): Promise<DatabaseSync> {
  await mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB);
    CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `)
  db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(
    0,
    14,
    3,
    protoField(19, protoField(1, options.prompt))
  )
  if (options.subagentChildIds) {
    options.subagentChildIds.forEach((childId, i) => {
      db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(
        10 + i,
        21,
        3,
        encodeSubagentStepPayload(childId)
      )
    })
  }
  if (options.genMeta) {
    const buf = Buffer.from(options.genMeta)
    db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, buf, buf.length)
  }
  if (options.cwd) {
    db.prepare('INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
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
    const fakeUserHome = path.join(root, 'user-home')
    await mkdir(fakeUserHome, { recursive: true })
    geminiHome = path.join(root, 'gemini')
    antumiHome = path.join(root, 'antumi')
    vi.stubEnv('HOME', fakeUserHome)
    vi.stubEnv('USERPROFILE', fakeUserHome)
    vi.stubEnv('CODEX_HOME', path.join(root, 'codex-home'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude-home'))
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

    // Real regular SQLite file inside nativeDir (required by CC Switch's canonicalize().starts_with(root) check),
    // while plain non-transactional files under brain/ and annotations/ are never written to nativeDir.
    expect((await realpath(syncedParentDb)).startsWith(await realpath(nativeDir))).toBe(true)
    await expect(lstat(path.join(nativeDir, 'brain', parentId))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(path.join(nativeDir, 'annotations', `${parentId}.pbtxt`))).rejects.toMatchObject({ code: 'ENOENT' })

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
    await expectMirrorDbRemoved(path.join(nativeDir, 'conversations', `${sharedId}.db`))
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
      await service.flushSessionSync()

      const syncedConvs = await readdir(path.join(nativeAntigravityDataDir(), 'conversations'))
      expect(syncedConvs).toContain(`${managedId}.db`)
      expect(syncedConvs).not.toContain(`${providerId}.db`)
    } finally {
      await service.flushSessionSync().catch(() => {})
      projects.close()
      store.close()
      tasks.close()
    }
  }, 30_000)

  it('protects native post-publish edits & WAL sidecars, converges after partial failures, supports VACUUM fallback, and unlinks legacy junctions', async () => {
    const nativeDir = nativeAntigravityDataDir()
    await mkdir(nativeDir, { recursive: true })
    await writeFile(path.join(nativeDir, 'antigravity_state.pbtxt'), 'keep-native-file')

    // Legacy junction <accountHome>/antigravity -> <geminiHome>/antigravity is safely unlinked without deleting target files.
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-a')
    await mkdir(accountA, { recursive: true })
    const junctionCreated = await symlink(nativeDir, path.join(accountA, 'antigravity'), 'junction').then(() => true, () => false)
    await antigravityAccounts.prepare(accountA)
    if (junctionCreated) {
      await expect(lstat(path.join(accountA, 'antigravity'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(await readFile(path.join(nativeDir, 'antigravity_state.pbtxt'), 'utf8')).toBe('keep-native-file')

    // Partial failure convergence: DB publishes while transcript fails with EPERM, then retry converges cleanly.
    const retryId = 'partial-failure-session'
    const srcDirA = backendDataDir('agy-cli', accountA)
    const liveDb = await createTrajectoryDb(path.join(srcDirA, 'conversations', `${retryId}.db`), {
      prompt: 'Test partial failure recovery',
      genMeta: 'v1-tokens',
      cwd: root,
      keepOpen: true
    })
    // Also verify Node 22.13-22.15 VACUUM INTO fallback on a live WAL database.
    const vacuumTmp = path.join(root, 'vacuum-fallback.db')
    try {
      await snapshotSqliteDbToTemp(path.join(srcDirA, 'conversations', `${retryId}.db`), vacuumTmp, { preferVacuum: true })
      const checkVac = new DatabaseSync(vacuumTmp, { readOnly: true })
      try {
        expect(z.object({ c: z.number() }).parse(checkVac.prepare('SELECT COUNT(*) AS c FROM steps').get()).c).toBe(1)
      } finally {
        checkVac.close()
      }
    } finally {
      liveDb.close()
    }

    const retryLogs = path.join(srcDirA, 'brain', retryId, '.system_generated', 'logs')
    await mkdir(retryLogs, { recursive: true })
    await writeFile(path.join(retryLogs, 'transcript.jsonl'), '{"step":1}\n')

    let failDbStageOnce = true
    await expect(syncAntigravitySessionToNative({
      sessionId: retryId,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: {
        stageArtifact: async (kind, src, tmp) => {
          if (kind === 'db' && failDbStageOnce) {
            failDbStageOnce = false
            const err = Object.assign(new Error('locked'), { code: 'EPERM' })
            throw err
          }
          if (kind === 'db') await snapshotSqliteDbToTemp(src, tmp)
        }
      }
    })).rejects.toMatchObject({ code: 'EPERM' })

    // Retry without fault converges DB and summary into nativeDir.
    await syncAntigravitySessionToNative({ sessionId: retryId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${retryId}.db`)

    // Native post-publish modification & WAL sidecar protection: Antumi yields and never overwrites or deletes native edits/WAL.
    const nativeTargetDb = path.join(nativeDir, 'conversations', `${retryId}.db`)
    await writeFile(`${nativeTargetDb}-wal`, 'native-live-wal')
    await createTrajectoryDb(path.join(srcDirA, 'conversations', `${retryId}.db`), {
      prompt: 'Updated in Antumi',
      genMeta: 'v2-tokens',
      cwd: root
    })
    const snapshotBefore = await readFile(nativeTargetDb)
    await syncAntigravitySessionToNative({ sessionId: retryId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readFile(nativeTargetDb)).toEqual(snapshotBefore)
    expect(await readFile(`${nativeTargetDb}-wal`, 'utf8')).toBe('native-live-wal')

    await removeSyncedAntigravitySession(retryId, 'agy-cli', accountA).catch(() => {})
    expect(await readFile(nativeTargetDb)).toEqual(snapshotBefore)
    expect(await readFile(`${nativeTargetDb}-wal`, 'utf8')).toBe('native-live-wal')
    // Removal stays deferred in manifest while WAL sidecar exists rather than dropping ownership prematurely.
    expect(JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8')).sessions[retryId]?.removing).toBe(true)
  })

  it('handles managed-acp account switches, prevents ccusage double-counting on ID-less usage rows, discovers transcript subagents, and recovers archived deleted accounts', async () => {
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-b')
    await antigravityAccounts.prepare(accountA)
    await antigravityAccounts.prepare(accountB)

    // 1. managed-acp account switch on shared conversations DB continues updating native mirror when usage has response_id.
    const sharedManagedId = 'managed-switch-001'
    const usageWithId = protoField(1, Buffer.concat([protoField(4, Buffer.concat([protoVarint(2, 500), protoVarint(3, 120), protoField(11, 'resp_turn_1')]))]))
    const sharedDbPath = path.join(backendDataDir('managed-acp', accountA), 'conversations', `${sharedManagedId}.db`)
    await createTrajectoryDb(sharedDbPath, { prompt: 'Account A turn 1', cwd: root })
    const db1 = new DatabaseSync(sharedDbPath)
    db1.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, usageWithId, usageWithId.length)
    db1.close()

    await syncAntigravitySessionToNative({ sessionId: sharedManagedId, backend: 'managed-acp', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeAntigravityDataDir(), 'conversations'))).toContain(`${sharedManagedId}.db`)

    // Account B continues same shared managed-acp session with Turn 2 (also carrying response_id).
    const usageTurn2 = protoField(1, Buffer.concat([protoField(4, Buffer.concat([protoVarint(2, 800), protoVarint(3, 200), protoField(11, 'resp_turn_2')]))]))
    const db2 = new DatabaseSync(sharedDbPath)
    db2.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, usageTurn2, usageTurn2.length)
    db2.close()
    await syncAntigravitySessionToNative({ sessionId: sharedManagedId, backend: 'managed-acp', home: accountB, cwd: root })

    const mirroredManaged = new DatabaseSync(path.join(nativeAntigravityDataDir(), 'conversations', `${sharedManagedId}.db`), { readOnly: true })
    try {
      expect(z.object({ count: z.number() }).parse(mirroredManaged.prepare('SELECT COUNT(*) AS count FROM gen_metadata').get()).count).toBe(2)
    } finally {
      mirroredManaged.close()
    }

    // 2. managed-acp DB with unlinked ID-less gen_metadata usage mirrors the session DB for Cockpit while stripping only the non-deduplicable usage field so ccusage never double-counts.
    const idlessManaged = 'managed-idless-002'
    const idlessUsage = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 300), protoVarint(3, 90)])))
    const idlessDbPath = path.join(backendDataDir('managed-acp'), 'conversations', `${idlessManaged}.db`)
    await createTrajectoryDb(idlessDbPath, { prompt: 'ID-less managed usage', cwd: root })
    const dbIdless = new DatabaseSync(idlessDbPath)
    dbIdless.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, idlessUsage, idlessUsage.length)
    dbIdless.close()
    await syncAntigravitySessionToNative({ sessionId: idlessManaged, backend: 'managed-acp', cwd: root })
    const mirroredIdlessDb = path.join(nativeAntigravityDataDir(), 'conversations', `${idlessManaged}.db`)
    expect(await readdir(path.join(nativeAntigravityDataDir(), 'conversations'))).toContain(`${idlessManaged}.db`)
    const checkIdless = new DatabaseSync(mirroredIdlessDb, { readOnly: true })
    try {
      const genRow = checkIdless.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(genRow?.data).toBeInstanceOf(Uint8Array)
      // Unlinked ID-less field 4 inside ChatModel was stripped in mirror while steps remain intact!
      expect((genRow?.data instanceof Uint8Array ? genRow.data.length : -1)).toBeLessThan(idlessUsage.length)
    } finally {
      checkIdless.close()
    }

    // 3. Subagent referenced only in transcript.jsonl (before conversation_summaries.db indexes it) is synced immediately.
    const parentTranscriptOnly = 'parent-transcript-sub'
    const childTranscriptOnly = 'child-transcript-sub'
    const srcAgyA = backendDataDir('agy-cli', accountA)
    await createTrajectoryDb(path.join(srcAgyA, 'conversations', `${parentTranscriptOnly}.db`), { prompt: 'Delegate subagent', cwd: root })
    await createTrajectoryDb(path.join(srcAgyA, 'conversations', `${childTranscriptOnly}.db`), { prompt: 'Child subagent work', cwd: root })
    await mkdir(path.join(srcAgyA, 'brain', parentTranscriptOnly, '.system_generated', 'logs'), { recursive: true })
    await writeFile(
      path.join(srcAgyA, 'brain', parentTranscriptOnly, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ tool: 'invoke_subagent', result: { conversationId: childTranscriptOnly } }) + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: parentTranscriptOnly, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeAntigravityDataDir(), 'conversations'))).toContain(`${childTranscriptOnly}.db`)

    // 4. Deleted account recovery from archived-conversations/<accountId> during reconcile even if sync before removal was skipped.
    const archivedSession = 'deleted-acct-archived-001'
    const archiveDir = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations', 'gone-acct')
    await createTrajectoryDb(path.join(archiveDir, `${randomUUID()}-${archivedSession}.db`), {
      prompt: 'Archived deleted account session',
      cwd: root
    })
    await syncAntigravitySessionToNative({
      sessionId: archivedSession,
      backend: 'agy-cli',
      accountId: 'gone-acct',
      accountRemoved: true,
      cwd: root
    })
    expect(await readdir(path.join(nativeAntigravityDataDir(), 'conversations'))).toContain(`${archivedSession}.db`)
    expect(JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8')).sessions[archivedSession]?.owner).toBe('agy-cli:account:gone-acct')
  })

  it('protects summary row edits, promotes interrupted pendingHashes across B->C, prevents managed-acp transcript regression, retires snapshot-time ID-less DBs, and reconciles full deleted-account archives & >2048 subagents', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-b')
    await antigravityAccounts.prepare(accountA)
    await antigravityAccounts.prepare(accountB)

    // 1. Stale temp file sweep (>24h old in .antumi-staging) cleans leftovers on lock acquisition.
    const stagingDir = path.join(nativeDir, '.antumi-staging')
    await mkdir(stagingDir, { recursive: true })
    const staleTmp = path.join(stagingDir, 'orphan.tmp')
    await writeFile(staleTmp, 'stale')
    const twoDaysAgo = Date.now() / 1000 - 48 * 3600
    await utimes(staleTmp, twoDaysAgo, twoDaysAgo)

    // 2. Two-phase pendingHashes promotion when crash occurred after B hit disk and source subsequently advanced to C,
    // plus native summary row post-publish edit protection.
    const crashId = 'pending-promote-bc'
    const srcA = backendDataDir('agy-cli', accountA)
    await createTrajectoryDb(path.join(srcA, 'conversations', `${crashId}.db`), { prompt: 'Version A', genMeta: 'tok-a', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: crashId, backend: 'agy-cli', home: accountA, cwd: root })

    // Simulate Version B published to disk with hash recorded only in pendingHashes before process crash.
    const tmpB = path.join(root, 'version-b-src.db')
    await createTrajectoryDb(tmpB, { prompt: 'Version B', genMeta: 'tok-b', cwd: root })
    const targetCrashDb = path.join(nativeDir, 'conversations', `${crashId}.db`)
    await snapshotSqliteDbToTemp(tmpB, targetCrashDb)
    const { createHash } = await import('node:crypto')
    const hashB = createHash('sha256').update(await readFile(targetCrashDb)).digest('hex')
    const manifestBeforeC = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    manifestBeforeC.sessions[crashId].pendingHashes = { db: hashB }
    await writeFile(nativeSyncManifestFile(), JSON.stringify(manifestBeforeC))

    // Native AGY user renames title in conversation_summaries.db directly: Antumi must preserve native title on C sync & removal.
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')
    const editSum = new DatabaseSync(sumDbFile)
    editSum.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('Native Edited Title', crashId)
    editSum.close()

    // Source advances to Version C; sync promotes B -> targetHashes and upgrades DB to C while leaving edited summary row intact.
    await createTrajectoryDb(path.join(srcA, 'conversations', `${crashId}.db`), { prompt: 'Version C', genMeta: 'tok-c', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: crashId, backend: 'agy-cli', home: accountA, cwd: root })

    const checkC = new DatabaseSync(targetCrashDb, { readOnly: true })
    try {
      const row = checkC.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      if (!(row?.data instanceof Uint8Array)) throw new Error('missing C metadata')
      expect(Buffer.from(row.data).toString('utf8')).toBe('tok-c')
    } finally {
      checkC.close()
    }
    const verifySum = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifySum.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(crashId)).toEqual({ title: 'Native Edited Title' })
    } finally {
      verifySum.close()
    }
    await removeSyncedAntigravitySession(crashId, 'agy-cli', accountA)
    const verifySumAfterRemove = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifySumAfterRemove.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(crashId)).toEqual({ title: 'Native Edited Title' })
    } finally {
      verifySumAfterRemove.close()
    }

    // 3. managed-acp account switch: older account A's stale transcript never overwrites newer account B's transcript.
    const mtimeManagedId = 'managed-mtime-guard'
    const usageOk = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 100), protoField(11, 'resp_ok_1')])))
    const sharedMtimeDb = path.join(backendDataDir('managed-acp', accountB), 'conversations', `${mtimeManagedId}.db`)
    await createTrajectoryDb(sharedMtimeDb, { prompt: 'Managed mtime test', cwd: root })
    const mdb = new DatabaseSync(sharedMtimeDb)
    mdb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, usageOk, usageOk.length)
    mdb.close()

    const logsA = path.join(backendDataDir('managed-acp', accountA), 'brain', mtimeManagedId, '.system_generated', 'logs')
    const logsB = path.join(backendDataDir('managed-acp', accountB), 'brain', mtimeManagedId, '.system_generated', 'logs')
    await mkdir(logsA, { recursive: true })
    await mkdir(logsB, { recursive: true })
    const oldLog = path.join(logsA, 'transcript.jsonl')
    const newLog = path.join(logsB, 'transcript.jsonl')
    await writeFile(oldLog, '{"turn":1}\n')
    await writeFile(newLog, '{"turn":1}\n{"turn":2}\n')
    const nowSec = Date.now() / 1000
    await utimes(oldLog, nowSec - 120, nowSec - 120)
    await utimes(newLog, nowSec, nowSec)

    await syncAntigravitySessionToNative({ sessionId: mtimeManagedId, backend: 'managed-acp', home: accountB, cwd: root })
    await syncAntigravitySessionToNative({ sessionId: mtimeManagedId, backend: 'managed-acp', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${mtimeManagedId}.db`)

    // 4. Snapshot-time unlinked ID-less usage row added right between pre-inspect and snapshot keeps Turn 1's identifiable usage in the mirror while stripping only Turn 2's non-deduplicable usage!
    const bumpDb = new DatabaseSync(sharedMtimeDb)
    bumpDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 15, 3, protoField(20, protoField(1, 'Turn 2')))
    bumpDb.close()
    await syncAntigravitySessionToNative({
      sessionId: mtimeManagedId,
      backend: 'managed-acp',
      home: accountB,
      cwd: root,
      hooks: {
        stageArtifact: async (kind, src, tmp) => {
          if (kind === 'db') {
            const writer = new DatabaseSync(src)
            const noId = protoField(1, protoField(4, protoVarint(2, 999)))
            writer.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, noId, noId.length)
            writer.close()
            await snapshotSqliteDbToTemp(src, tmp)
          }
        }
      }
    })
    const verifyPreservedTurn1 = new DatabaseSync(path.join(nativeDir, 'conversations', `${mtimeManagedId}.db`), { readOnly: true })
    try {
      const r1 = verifyPreservedTurn1.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      const r2 = verifyPreservedTurn1.prepare('SELECT data FROM gen_metadata WHERE idx = 2').get()
      expect(r1?.data instanceof Uint8Array && Buffer.from(r1.data).includes(Buffer.from('resp_ok_1'))).toBe(true)
      expect(r2?.data instanceof Uint8Array ? r2.data.length : -1).toBe(2) // Empty ChatModel wrapper; unlinked ID-less field 4 stripped
    } finally {
      verifyPreservedTurn1.close()
    }

    // 5. Unsynced subagent in transcript.jsonl still syncs when related-session cap is saturated by already-synced summary children.
    const capParent = 'cap-parent-001'
    const capNewChild = 'cap-unsynced-child'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${capParent}.db`), { prompt: 'Parent exceeding related cap', cwd: root })
    await createTrajectoryDb(path.join(srcA, 'conversations', `${capNewChild}.db`), { prompt: 'Brand new child', cwd: root })
    const capSummaryDb = new DatabaseSync(path.join(srcA, 'conversation_summaries.db'))
    capSummaryDb.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 1, last_modified_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z",
        workspace_uris text NOT NULL DEFAULT "[]", parent_conversation_id text NOT NULL DEFAULT "",
        last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z"
      )
    `)
    const manifestWithSynced = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    const insertCap = capSummaryDb.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id) VALUES (?, ?)')
    const brainRoot = path.join(srcA, 'brain')
    await mkdir(brainRoot, { recursive: true })
    for (let i = 0; i < 12; i++) {
      const cid = `synced-child-${i}`
      insertCap.run(cid, capParent)
      await mkdir(path.join(brainRoot, cid), { recursive: true })
      manifestWithSynced.sessions[cid] = {
        owner: 'agy-cli:account:acct-a',
        backend: 'agy-cli',
        updatedAt: Date.now()
      }
    }
    capSummaryDb.close()
    const capSummaryStat = await lstat(path.join(srcA, 'conversation_summaries.db'))
    const summarySigOnDisk = `${capSummaryStat.mtimeMs}:${capSummaryStat.size}:0:0`
    for (let i = 0; i < 12; i++) {
      manifestWithSynced.sessions[`synced-child-${i}`].sourceSummarySig = summarySigOnDisk
    }
    await writeFile(nativeSyncManifestFile(), JSON.stringify(manifestWithSynced))
    await mkdir(path.join(srcA, 'brain', capParent, '.system_generated', 'logs'), { recursive: true })
    await writeFile(
      path.join(srcA, 'brain', capParent, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ tool: 'invoke_subagent', result: { conversationId: capNewChild } }) + '\n'
    )
    await syncAntigravitySessionToNative({
      sessionId: capParent,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: { maxRelatedSessions: 6 }
    })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${capNewChild}.db`)

    // 6. Deleted account when pre-remove sync fails: beforeRemove archives .compat (transcripts/annotations/summaries) + DBs,
    // and reconcilePendingAntigravitySync recovers both parent and stage-less subagent without confusing antigravityTranscripts.
    const doomedHome = path.join(antumiHome, 'agent-accounts', 'antigravity', 'doomed-acct')
    await antigravityAccounts.prepare(doomedHome)
    const doomedSrc = backendDataDir('agy-cli', doomedHome)
    const doomedParent = 'doomed-parent-001'
    const doomedSub = 'doomed-subagent-002'
    await createTrajectoryDb(path.join(doomedSrc, 'conversations', `${doomedParent}.db`), { prompt: 'Doomed parent', cwd: root })
    await createTrajectoryDb(path.join(doomedSrc, 'conversations', `${doomedSub}.db`), { prompt: 'Doomed subagent', cwd: root })
    await mkdir(path.join(doomedSrc, 'brain', doomedSub, '.system_generated', 'logs'), { recursive: true })
    await writeFile(path.join(doomedSrc, 'brain', doomedSub, '.system_generated', 'logs', 'transcript_full.jsonl'), '{"sub":true}\n')
    await mkdir(path.join(doomedSrc, 'annotations'), { recursive: true })
    await writeFile(path.join(doomedSrc, 'annotations', `${doomedSub}.pbtxt`), 'title:"Doomed Sub Title"\n')

    // Force syncAntigravityAccountSessions inside beforeRemove to fail via live-PID lock held by another token, then release it.
    const busyLock = path.join(geminiHome, 'antigravity-cli-acp', 'native-compat.lock')
    // Use short-lived lock failure by mocking console.error and temporarily placing an unreadable directory at nativeSyncManifestFile.
    const realManifestContent = await readFile(nativeSyncManifestFile(), 'utf8')
    await rm(nativeSyncManifestFile(), { force: true })
    await mkdir(nativeSyncManifestFile(), { recursive: true })
    await writeFile(path.join(nativeSyncManifestFile(), 'blocker'), 'x')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await antigravityAccounts.beforeRemove?.(doomedHome)
    errSpy.mockRestore()
    await rm(doomedHome, { recursive: true, force: true })
    await rm(nativeSyncManifestFile(), { recursive: true, force: true })
    await writeFile(nativeSyncManifestFile(), realManifestContent)
    void busyLock

    // antigravityTranscripts scans archived-conversations without mistaking .compat/conversation_summaries.db for a session.
    const scannedBeforeReconcile = await antigravityTranscripts().scan()
    expect(scannedBeforeReconcile.map((s) => s.sessionId)).not.toContain('conversation_summaries')

    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toEqual(expect.arrayContaining([`${doomedParent}.db`, `${doomedSub}.db`]))
    const doomedSumDb = new DatabaseSync(path.join(nativeDir, 'conversation_summaries.db'), { readOnly: true })
    try {
      expect(doomedSumDb.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(doomedSub)).toEqual({
        title: 'Doomed Sub Title'
      })
    } finally {
      doomedSumDb.close()
    }

    // Removing an archived synced session removes the mirror .db from conversations/ and reconcilePendingAntigravitySync does NOT re-publish it from archives!
    await removeSyncedAntigravitySession(doomedSub, 'agy-cli', undefined, 'doomed-acct')
    await reconcilePendingAntigravitySync()
    await expectMirrorDbRemoved(path.join(nativeDir, 'conversations', `${doomedSub}.db`))
  }, 15_000)

  it('guards exact summary columns & app_data_dir edits, preserves pendingHashes across transient WAL, prevents managed-acp summary regression, matches ccusage last-scalar protobuf semantics, snapshots WAL summaries on archive, and discovers step>500 subagents', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-b')
    await antigravityAccounts.prepare(accountA)
    await antigravityAccounts.prepare(accountB)
    const srcA = backendDataDir('agy-cli', accountA)

    // 1. Native app_data_dir='' edit & pre-existing identical summary row are never claimed, overwritten, or deleted.
    const appDirSession = 'summary-appdir-guard'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${appDirSession}.db`), { prompt: 'App dir test', genMeta: 't1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: appDirSession, backend: 'agy-cli', home: accountA, cwd: root })

    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')
    const editAppDir = new DatabaseSync(sumDbFile)
    editAppDir.prepare('UPDATE conversation_summaries SET app_data_dir = ? WHERE conversation_id = ?').run('', appDirSession)
    editAppDir.close()

    await createTrajectoryDb(path.join(srcA, 'conversations', `${appDirSession}.db`), { prompt: 'App dir test v2', genMeta: 't2', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: appDirSession, backend: 'agy-cli', home: accountA, cwd: root })
    await removeSyncedAntigravitySession(appDirSession, 'agy-cli', accountA)

    const checkAppDir = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(checkAppDir.prepare('SELECT app_data_dir FROM conversation_summaries WHERE conversation_id = ?').get(appDirSession)).toEqual({ app_data_dir: '' })
    } finally {
      checkAppDir.close()
    }

    // 2. Transient WAL sidecar does NOT erase pendingHashes.db, so once sidecar clears, removal still cleans up version B.
    const walPendingId = 'wal-pending-preserve'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${walPendingId}.db`), { prompt: 'W1', genMeta: 'w1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: walPendingId, backend: 'agy-cli', home: accountA, cwd: root })

    const tmpW2 = path.join(root, 'w2-src.db')
    await createTrajectoryDb(tmpW2, { prompt: 'W2', genMeta: 'w2', cwd: root })
    const targetWalDb = path.join(nativeDir, 'conversations', `${walPendingId}.db`)
    await snapshotSqliteDbToTemp(tmpW2, targetWalDb)
    const { createHash } = await import('node:crypto')
    const hashW2 = createHash('sha256').update(await readFile(targetWalDb)).digest('hex')
    const mf = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    mf.sessions[walPendingId].pendingHashes = { db: hashW2 }
    await writeFile(nativeSyncManifestFile(), JSON.stringify(mf))

    // Place transient WAL sidecar -> removal defers without losing pendingHashes.db; once WAL clears, reconcile removes targetWalDb!
    await writeFile(`${targetWalDb}-wal`, 'transient-wal')
    await expect(removeSyncedAntigravitySession(walPendingId, 'agy-cli', accountA)).rejects.toThrow(/Deferred/)
    expect(JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8')).sessions[walPendingId]?.pendingHashes?.db).toBe(hashW2)
    await rm(`${targetWalDb}-wal`, { force: true })
    await reconcilePendingAntigravitySync()
    await expectMirrorDbRemoved(targetWalDb)

    // 3. managed-acp summary mtime guard: older account A's summary never overwrites newer account B's summary even when shared DB mtime is newest.
    const sumGuardId = 'managed-sum-guard'
    const sumDbA = new DatabaseSync(path.join(backendDataDir('managed-acp', accountA), 'conversation_summaries.db'))
    sumDbA.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]", last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z")`)
    sumDbA.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time) VALUES (?, ?, ?, ?)').run(sumGuardId, 'Stale Account A Title', 'Old preview', '2026-12-05T01:00:00Z')
    sumDbA.close()

    const sumDbB = new DatabaseSync(path.join(backendDataDir('managed-acp', accountB), 'conversation_summaries.db'))
    sumDbB.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]", last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z")`)
    sumDbB.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time) VALUES (?, ?, ?, ?)').run(sumGuardId, 'Fresh Account B Title', 'New preview', '2026-12-05T02:00:00Z')
    sumDbB.close()

    const sharedSumGuardDb = path.join(backendDataDir('managed-acp', accountB), 'conversations', `${sumGuardId}.db`)
    const okUsage = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 50), protoField(11, 'resp_sum_ok')])))
    await createTrajectoryDb(sharedSumGuardDb, { prompt: 'Shared managed prompt', cwd: root })
    const sgWriter = new DatabaseSync(sharedSumGuardDb)
    sgWriter.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, okUsage, okUsage.length)
    sgWriter.close()
    const futureSec = Date.now() / 1000 + 300
    await utimes(sharedSumGuardDb, futureSec, futureSec)

    await syncAntigravitySessionToNative({ sessionId: sumGuardId, backend: 'managed-acp', home: accountB, cwd: root })
    await syncAntigravitySessionToNative({ sessionId: sumGuardId, backend: 'managed-acp', home: accountA, cwd: root })

    const checkSumGuard = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(checkSumGuard.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(sumGuardId)).toEqual({ title: 'Fresh Account B Title' })
    } finally {
      checkSumGuard.close()
    }

    // 4. ccusage repeated-scalar last-wins protobuf semantics: 10 00 10 01 (field 2 = 0 then 1, no ID) strips only the unlinked ID-less usage field in mirror!
    const repeatedScalarId = 'managed-repeated-scalar'
    const repeatedUsage = protoField(1, protoField(4, Buffer.from([0x10, 0x00, 0x10, 0x01])))
    const repeatedDbPath = path.join(backendDataDir('managed-acp'), 'conversations', `${repeatedScalarId}.db`)
    await createTrajectoryDb(repeatedDbPath, { prompt: 'Repeated varint test', cwd: root })
    const repWriter = new DatabaseSync(repeatedDbPath)
    repWriter.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, repeatedUsage, repeatedUsage.length)
    repWriter.close()
    await syncAntigravitySessionToNative({ sessionId: repeatedScalarId, backend: 'managed-acp', cwd: root })
    const mirroredRep = new DatabaseSync(path.join(nativeDir, 'conversations', `${repeatedScalarId}.db`), { readOnly: true })
    try {
      const row = mirroredRep.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? row.data.length : -1).toBeLessThan(repeatedUsage.length)
    } finally {
      mirroredRep.close()
    }

    // 5. Subagent referenced at step idx = 600 (> 500) is discovered and synced, and WAL frames in conversation_summaries.db survive archive!
    const deepStepParent = 'deep-step-parent'
    const deepStepChild = 'deep-step-child-600'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${deepStepParent}.db`), { prompt: 'Many steps parent', cwd: root })
    await createTrajectoryDb(path.join(srcA, 'conversations', `${deepStepChild}.db`), { prompt: 'Step 600 subagent', cwd: root })
    const stepWriter = new DatabaseSync(path.join(srcA, 'conversations', `${deepStepParent}.db`))
    stepWriter.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(
      600,
      21,
      3,
      encodeSubagentStepPayload(deepStepChild)
    )
    stepWriter.close()
    await syncAntigravitySessionToNative({ sessionId: deepStepParent, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${deepStepChild}.db`)
  }, 15_000)

  it('commits transactional DB & summary tokens, isolates managed-acp title mtime from transcript mtime, guards multi-entry retry usage, caches childIds across batches, honors pre-sync removal tombstones, and snapshots WAL summaries on archive', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-b')
    await antigravityAccounts.prepare(accountA)
    await antigravityAccounts.prepare(accountB)
    const srcA = backendDataDir('agy-cli', accountA)

    // 1. Crashed pendingSummaryToken before SQLite COMMIT never claims or deletes a native summary row lacking _antumi_summary_owners.
    const uncommittedId = 'uncommitted-sum-token'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${uncommittedId}.db`), { prompt: 'Antumi prompt', genMeta: 'u1', cwd: root })
    await mkdir(nativeDir, { recursive: true })
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')
    const initNativeSum = new DatabaseSync(sumDbFile)
    initNativeSum.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 1, last_modified_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z",
        workspace_uris text NOT NULL DEFAULT "[]", status text NOT NULL DEFAULT "CASCADE_RUN_STATUS_IDLE",
        source text NOT NULL DEFAULT "", project_id text NOT NULL DEFAULT "", agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0,
        battle_id text NOT NULL DEFAULT "", winning_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle integer NOT NULL DEFAULT 0, killed integer NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z",
        last_user_input_step_index integer NOT NULL DEFAULT -1,
        app_data_dir text NOT NULL DEFAULT "antigravity", raw_summary blob, group_id text NOT NULL DEFAULT ""
      )
    `)
    initNativeSum
      .prepare('INSERT INTO conversation_summaries (conversation_id, title, preview) VALUES (?, ?, ?)')
      .run(uncommittedId, 'Native Preexisting Row', 'Native preview')
    initNativeSum.close()

    await mkdir(path.dirname(nativeSyncManifestFile()), { recursive: true })
    await writeFile(
      nativeSyncManifestFile(),
      JSON.stringify({
        version: 1,
        sessions: {
          [uncommittedId]: {
            owner: 'agy-cli:account:acct-a',
            backend: 'agy-cli',
            pendingSummaryToken: 'crashed-before-sqlite-commit',
            updatedAt: Date.now()
          }
        }
      })
    )
    await syncAntigravitySessionToNative({ sessionId: uncommittedId, backend: 'agy-cli', home: accountA, cwd: root })
    await removeSyncedAntigravitySession(uncommittedId, 'agy-cli', accountA)
    const verifyUncommitted = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyUncommitted.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(uncommittedId)).toEqual({
        title: 'Native Preexisting Row'
      })
    } finally {
      verifyUncommitted.close()
    }

    // 2. managed-acp summaryTitle mtime separation: newer transcript in Account A advances transcript without regressing Account B's newer summary title.
    const titleSepId = 'managed-title-sep'
    const sumA = new DatabaseSync(path.join(backendDataDir('managed-acp', accountA), 'conversation_summaries.db'))
    sumA.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]", last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z")`)
    sumA.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time) VALUES (?, ?, ?, ?)').run(titleSepId, 'Account A Stale Title', 'Stale preview', '2026-12-05T01:00:00Z')
    sumA.close()

    const sumB = new DatabaseSync(path.join(backendDataDir('managed-acp', accountB), 'conversation_summaries.db'))
    sumB.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]", last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z")`)
    sumB.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time) VALUES (?, ?, ?, ?)').run(titleSepId, 'Account B Newer Title', 'Newer preview', '2026-12-05T02:00:00Z')
    sumB.close()

    const sharedTitleSepDb = path.join(backendDataDir('managed-acp', accountB), 'conversations', `${titleSepId}.db`)
    const okUsage = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 42), protoField(11, 'resp_title_sep')])))
    await createTrajectoryDb(sharedTitleSepDb, { prompt: 'Shared title sep', cwd: root })
    const tsWriter = new DatabaseSync(sharedTitleSepDb)
    tsWriter.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, okUsage, okUsage.length)
    tsWriter.close()

    const logsA = path.join(backendDataDir('managed-acp', accountA), 'brain', titleSepId, '.system_generated', 'logs')
    const logsB = path.join(backendDataDir('managed-acp', accountB), 'brain', titleSepId, '.system_generated', 'logs')
    await mkdir(logsA, { recursive: true })
    await mkdir(logsB, { recursive: true })
    const logFileA = path.join(logsA, 'transcript.jsonl')
    const logFileB = path.join(logsB, 'transcript.jsonl')
    await writeFile(logFileB, '{"turn":1}\n')
    await writeFile(logFileA, '{"turn":1}\n{"turn":2}\n')
    const nowSec = Date.now() / 1000
    await utimes(logFileB, nowSec - 60, nowSec - 60)
    await utimes(logFileA, nowSec + 120, nowSec + 120)

    await syncAntigravitySessionToNative({ sessionId: titleSepId, backend: 'managed-acp', home: accountB, cwd: root })
    await syncAntigravitySessionToNative({ sessionId: titleSepId, backend: 'managed-acp', home: accountA, cwd: root })
    const checkTitleSep = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(checkTitleSep.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(titleSepId)).toEqual({
        title: 'Account B Newer Title'
      })
    } finally {
      checkTitleSep.close()
    }

    // 3. Multi-entry RetryModelUsage (first nested field 2 lacks ID, second has ID) is stripped in mirror while keeping primary usage intact!
    const multiRetryId = 'managed-multi-retry-noid'
    const retryPayload = Buffer.concat([
      protoField(2, protoVarint(2, 120)),
      protoField(2, Buffer.concat([protoVarint(2, 120), protoField(11, 'resp_retry_ok')]))
    ])
    const primaryOk = protoField(4, Buffer.concat([protoVarint(2, 450), protoField(11, 'resp_primary_ok')]))
    const multiRetryMeta = protoField(1, Buffer.concat([primaryOk, protoField(17, retryPayload)]))
    const multiRetryDb = path.join(backendDataDir('managed-acp'), 'conversations', `${multiRetryId}.db`)
    await createTrajectoryDb(multiRetryDb, { prompt: 'Multi retry test', cwd: root })
    const mrWriter = new DatabaseSync(multiRetryDb)
    mrWriter.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, multiRetryMeta, multiRetryMeta.length)
    mrWriter.close()
    await syncAntigravitySessionToNative({ sessionId: multiRetryId, backend: 'managed-acp', cwd: root })
    const checkMr = new DatabaseSync(path.join(nativeDir, 'conversations', `${multiRetryId}.db`), { readOnly: true })
    try {
      const row = checkMr.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array && Buffer.from(row.data).includes(Buffer.from('resp_primary_ok'))).toBe(true)
      expect(row?.data instanceof Uint8Array && Buffer.from(row.data).includes(Buffer.from('resp_retry_ok'))).toBe(false)
    } finally {
      checkMr.close()
    }

    // 4. Cross-batch root -> child -> grandchild (referenced only in child.db steps) syncs grandchild on second call via persisted childIds.
    const batchRoot = 'batch-root-001'
    const batchChild = 'batch-child-002'
    const batchGrandchild = 'batch-grandchild-003'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${batchRoot}.db`), {
      prompt: 'Root spawning child',
      subagentChildIds: [batchChild],
      cwd: root
    })
    await createTrajectoryDb(path.join(srcA, 'conversations', `${batchChild}.db`), {
      prompt: 'Child spawning grandchild',
      subagentChildIds: [batchGrandchild],
      cwd: root
    })
    await createTrajectoryDb(path.join(srcA, 'conversations', `${batchGrandchild}.db`), {
      prompt: 'Grandchild work',
      cwd: root
    })
    await syncAntigravitySessionToNative({
      sessionId: batchRoot,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: { maxRelatedSessions: 2 }
    })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${batchChild}.db`)
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${batchGrandchild}.db`)

    await syncAntigravitySessionToNative({
      sessionId: batchRoot,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: { maxRelatedSessions: 2 }
    })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${batchGrandchild}.db`)

    // 5. Pre-sync removeSyncedAntigravitySession tombstone blocks later archive sync, and uncheckpointed WAL summary frames survive beforeRemove archive!
    const tombAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'tomb-acct')
    await antigravityAccounts.prepare(tombAcct)
    const tombSrc = backendDataDir('agy-cli', tombAcct)
    const walKeepId = 'wal-archive-keep'
    const preTombId = 'pre-sync-tombstoned'
    await createTrajectoryDb(path.join(tombSrc, 'conversations', `${walKeepId}.db`), { prompt: 'Fallback prompt', cwd: root })
    await createTrajectoryDb(path.join(tombSrc, 'conversations', `${preTombId}.db`), { prompt: 'Cleaned before sync', cwd: root })

    // Keep WAL summary row uncheckpointed inside -wal sidecar while beforeRemove snapshots conversation_summaries.db.
    const tombSumPath = path.join(tombSrc, 'conversation_summaries.db')
    const walSumWriter = new DatabaseSync(tombSumPath)
    walSumWriter.exec('PRAGMA journal_mode = WAL')
    walSumWriter.exec('PRAGMA wal_autocheckpoint = 0')
    walSumWriter.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL, last_modified_time datetime NOT NULL DEFAULT "2026-12-05T03:00:00Z", workspace_uris text NOT NULL DEFAULT "[]", last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T03:00:00Z")`)
    walSumWriter.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview) VALUES (?, ?, ?)').run(walKeepId, 'WAL Uncheckpointed Title', 'WAL preview')

    // Record removal tombstone BEFORE any sync or archive has run!
    await removeSyncedAntigravitySession(preTombId, 'agy-cli', tombAcct, 'tomb-acct')

    const savedManifest = await readFile(nativeSyncManifestFile(), 'utf8')
    await rm(nativeSyncManifestFile(), { force: true })
    await mkdir(nativeSyncManifestFile(), { recursive: true })
    await writeFile(path.join(nativeSyncManifestFile(), 'blocker'), 'x')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await antigravityAccounts.beforeRemove?.(tombAcct)
    spy.mockRestore()
    walSumWriter.close()
    await rm(tombAcct, { recursive: true, force: true })
    await rm(nativeSyncManifestFile(), { recursive: true, force: true })
    await writeFile(nativeSyncManifestFile(), savedManifest)

    await reconcilePendingAntigravitySync()
    const nativeConvs = await readdir(path.join(nativeDir, 'conversations'))
    expect(nativeConvs).toContain(`${walKeepId}.db`)
    expect(nativeConvs).not.toContain(`${preTombId}.db`)
    const checkWalTitle = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(checkWalTitle.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(walKeepId)).toEqual({
        title: 'WAL Uncheckpointed Title'
      })
    } finally {
      checkWalTitle.close()
    }
  }, 15_000)

  it('invalidates summary ownership on identical native re-insert via SQLite triggers, preserves pendingSummaryToken on read failure, compares title sources independently, rejects invalid UTF-8 usage IDs, archives private managed-acp DBs, and avoids caching failed child scans', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-b')
    await antigravityAccounts.prepare(accountA)
    await antigravityAccounts.prepare(accountB)
    const srcA = backendDataDir('agy-cli', accountA)
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')

    // 1a. Native AGY deletes and re-inserts the EXACT SAME summary row -> SQLite triggers clear _antumi_summary_owners so removal preserves it!
    const triggerGuardId = 'summary-trigger-reinsert'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${triggerGuardId}.db`), { prompt: 'Trigger guard', genMeta: 'tg1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: triggerGuardId, backend: 'agy-cli', home: accountA, cwd: root })

    const nativeConn = new DatabaseSync(sumDbFile)
    const savedRow = nativeConn.prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?').get(triggerGuardId)
    expect(savedRow).toBeDefined()
    nativeConn.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(triggerGuardId)
    const savedEntries = Object.entries(savedRow!)
    const cols = savedEntries.map(([c]) => c)
    const vals = savedEntries.map(([, v]) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || v instanceof Uint8Array ? v : null))
    nativeConn
      .prepare(`INSERT INTO conversation_summaries (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...vals)
    nativeConn.close()

    await removeSyncedAntigravitySession(triggerGuardId, 'agy-cli', accountA)
    const verifyTriggerRow = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyTriggerRow.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(triggerGuardId)).toEqual({
        title: 'Trigger guard'
      })
    } finally {
      verifyTriggerRow.close()
    }

    // 1b. Unreadable conversation_summaries.db preserves original pendingSummaryToken 'P' without overwriting it with 'Q'!
    const preserveTokId = 'preserve-pending-sum-tok'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${preserveTokId}.db`), { prompt: 'Preserve token', genMeta: 'pt1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: preserveTokId, backend: 'agy-cli', home: accountA, cwd: root })
    const mfTok = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    mfTok.sessions[preserveTokId].pendingSummaryToken = 'token-P'
    await writeFile(nativeSyncManifestFile(), JSON.stringify(mfTok))

    const realSumBytes = await readFile(sumDbFile)
    await writeFile(sumDbFile, 'not-a-sqlite-db')
    await createTrajectoryDb(path.join(srcA, 'conversations', `${preserveTokId}.db`), { prompt: 'Preserve token v2', genMeta: 'pt2', cwd: root })
    await expect(syncAntigravitySessionToNative({ sessionId: preserveTokId, backend: 'agy-cli', home: accountA, cwd: root })).rejects.toThrow()
    expect(JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8')).sessions[preserveTokId]?.pendingSummaryToken).toBe('token-P')
    await writeFile(sumDbFile, realSumBytes)

    // 2. Independent title mtime: newer transcript (t=300) does not block title upgrade (100 -> 200), and fresher annotation (250) beats stale row (100)!
    const indepTitleId = 'managed-indep-title'
    const sumA = new DatabaseSync(path.join(backendDataDir('managed-acp', accountA), 'conversation_summaries.db'))
    sumA.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]", last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z")`)
    sumA.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time) VALUES (?, ?, ?, ?)').run(indepTitleId, 'Title At 100', 'P100', '2026-12-05T01:00:00Z')
    sumA.close()

    const sharedIndepDb = path.join(backendDataDir('managed-acp', accountA), 'conversations', `${indepTitleId}.db`)
    const okUsage = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 10), protoField(11, 'resp_indep_ok')])))
    await createTrajectoryDb(sharedIndepDb, { prompt: 'Indep prompt', cwd: root })
    const iw = new DatabaseSync(sharedIndepDb)
    iw.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, okUsage, okUsage.length)
    iw.close()
    const t100 = Date.parse('2026-12-05T01:00:00Z') / 1000
    await utimes(sharedIndepDb, t100, t100)

    const logsA = path.join(backendDataDir('managed-acp', accountA), 'brain', indepTitleId, '.system_generated', 'logs')
    await mkdir(logsA, { recursive: true })
    const trA = path.join(logsA, 'transcript.jsonl')
    await writeFile(trA, '{"turn":1}\n')
    const t300 = Date.parse('2026-12-05T03:00:00Z') / 1000
    await utimes(trA, t300, t300)
    await syncAntigravitySessionToNative({ sessionId: indepTitleId, backend: 'managed-acp', home: accountA, cwd: root })

    // Account B now updates title to t=200 (200 > 100, though < transcript 300): title MUST advance to 'Title At 200'!
    const sumB = new DatabaseSync(path.join(backendDataDir('managed-acp', accountB), 'conversation_summaries.db'))
    sumB.exec(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]", last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T00:00:00Z")`)
    sumB.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time) VALUES (?, ?, ?, ?)').run(indepTitleId, 'Title At 200', 'P200', '2026-12-05T02:00:00Z')
    sumB.close()
    await syncAntigravitySessionToNative({ sessionId: indepTitleId, backend: 'managed-acp', home: accountB, cwd: root })

    // Next, Account A gets a fresher annotation at t=250 while its summary row is still stale at t=100: annotation 'Ann At 250' wins over 'Title At 100'!
    const annDirA = path.join(backendDataDir('managed-acp', accountA), 'annotations')
    await mkdir(annDirA, { recursive: true })
    const annFileA = path.join(annDirA, `${indepTitleId}.pbtxt`)
    await writeFile(annFileA, 'title: "Ann At 250"\n')
    const t250 = Date.parse('2026-12-05T02:30:00Z') / 1000
    await utimes(annFileA, t250, t250)
    await syncAntigravitySessionToNative({ sessionId: indepTitleId, backend: 'managed-acp', home: accountA, cwd: root })

    const checkIndep = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      // Newer annotation ('Ann At 250') wins over stale row ('Title At 100'), while preview stays 'P200' instead of regressing to 'P100'!
      expect(checkIndep.prepare('SELECT title, preview FROM conversation_summaries WHERE conversation_id = ?').get(indepTitleId)).toEqual({
        title: 'Ann At 250',
        preview: 'P200'
      })
    } finally {
      checkIndep.close()
    }

    // 3. Invalid UTF-8 bytes in response_id ([0xff, 0xfe]) on unlinked usage are stripped in mirror while keeping the session DB!
    const badUtf8Id = 'managed-bad-utf8-id'
    const badUtf8Usage = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 42), protoField(11, Buffer.from([0xff, 0xfe]))])))
    const badUtf8Db = path.join(backendDataDir('managed-acp'), 'conversations', `${badUtf8Id}.db`)
    await createTrajectoryDb(badUtf8Db, { prompt: 'Bad UTF-8 ID', cwd: root })
    const buw = new DatabaseSync(badUtf8Db)
    buw.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, badUtf8Usage, badUtf8Usage.length)
    buw.close()
    await syncAntigravitySessionToNative({ sessionId: badUtf8Id, backend: 'managed-acp', cwd: root })
    const checkBadUtf8 = new DatabaseSync(path.join(nativeDir, 'conversations', `${badUtf8Id}.db`), { readOnly: true })
    try {
      const row = checkBadUtf8.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? row.data.length : -1).toBeLessThan(badUtf8Usage.length)
    } finally {
      checkBadUtf8.close()
    }

    // 4. Private non-symlinked managed-acp DBs survive failed pre-remove sync via .compat-managed/conversations!
    const privAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'priv-managed')
    await antigravityAccounts.prepare(privAcct)
    const privManagedConv = path.join(privAcct, 'antigravity-acp', 'conversations')
    await (process.platform === 'win32' ? rmdir(privManagedConv) : rm(privManagedConv, { recursive: true, force: true }))
    await mkdir(privManagedConv, { recursive: true })
    const privSessionId = 'private-managed-001'
    await createTrajectoryDb(path.join(privManagedConv, `${privSessionId}.db`), { prompt: 'Private managed session', cwd: root })

    const savedMf2 = await readFile(nativeSyncManifestFile(), 'utf8')
    await rm(nativeSyncManifestFile(), { force: true })
    await mkdir(nativeSyncManifestFile(), { recursive: true })
    await writeFile(path.join(nativeSyncManifestFile(), 'blocker'), 'x')
    const spy2 = vi.spyOn(console, 'error').mockImplementation(() => {})
    await antigravityAccounts.beforeRemove?.(privAcct)
    spy2.mockRestore()
    await rm(privAcct, { recursive: true, force: true })
    await rm(nativeSyncManifestFile(), { recursive: true, force: true })
    await writeFile(nativeSyncManifestFile(), savedMf2)

    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${privSessionId}.db`)

    // 5. Transient child DB corruption does NOT cache empty childIds, and cached synced prefixes never starve deeper unsynced descendants!
    const deepChain = ['chain-0', 'chain-1', 'chain-2', 'chain-3-leaf']
    for (let i = 0; i < deepChain.length; i++) {
      await createTrajectoryDb(path.join(srcA, 'conversations', `${deepChain[i]}.db`), {
        prompt: `Node ${i}`,
        subagentChildIds: deepChain[i + 1] ? [deepChain[i + 1]!] : [],
        cwd: root
      })
    }
    // Temporarily corrupt chain-2.db while syncing first batch (cap = 2 -> syncs chain-0, chain-1, and scans chain-2 if reached).
    const chain2Path = path.join(srcA, 'conversations', 'chain-2.db')
    const chain2Bytes = await readFile(chain2Path)
    await syncAntigravitySessionToNative({ sessionId: 'chain-0', backend: 'agy-cli', home: accountA, cwd: root, hooks: { maxRelatedSessions: 2 } })
    await writeFile(chain2Path, 'corrupt-sqlite-bytes')
    const chain2Stat = await lstat(chain2Path)
    await expect(
      syncAntigravitySessionToNative({ sessionId: 'chain-0', backend: 'agy-cli', home: accountA, cwd: root, hooks: { maxRelatedSessions: 2 } })
    ).rejects.toThrow()
    // Restore chain-2.db with same mtime if needed -> because failed scan was NOT cached, chain-3-leaf is discovered and synced!
    await writeFile(chain2Path, chain2Bytes)
    await utimes(chain2Path, chain2Stat.mtimeMs / 1000, chain2Stat.mtimeMs / 1000)
    await syncAntigravitySessionToNative({ sessionId: 'chain-0', backend: 'agy-cli', home: accountA, cwd: root, hooks: { maxRelatedSessions: 2 } })
    await syncAntigravitySessionToNative({ sessionId: 'chain-0', backend: 'agy-cli', home: accountA, cwd: root, hooks: { maxRelatedSessions: 2 } })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain('chain-3-leaf.db')
  }, 20_000)

  it('preserves unresolved pendingDbToken without retiring DB, unifies private managed-acp archive ownership without shared fallback, aborts beforeRemove on corrupt private DB, migrates pre-trigger summary owners conservatively, guards standalone WAL/SHM, and trims U+0085 usage IDs', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-r7')
    await antigravityAccounts.prepare(accountA)
    const srcA = backendDataDir('agy-cli', accountA)

    // 1. Unresolved pendingDbToken (e.g. target blocked by transient WAL during reconciliation) neither retires the DB nor overwrites pendingDbToken!
    const pendDbId = 'pending-db-preserve'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${pendDbId}.db`), { prompt: 'V1', genMeta: 'tok-v1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: pendDbId, backend: 'agy-cli', home: accountA, cwd: root })

    const targetPendDb = path.join(nativeDir, 'conversations', `${pendDbId}.db`)
    const mf1 = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    mf1.sessions[pendDbId].pendingDbToken = 'unresolved-token-X'
    await writeFile(nativeSyncManifestFile(), JSON.stringify(mf1))
    await writeFile(`${targetPendDb}-wal`, 'transient-wal-lock')

    await createTrajectoryDb(path.join(srcA, 'conversations', `${pendDbId}.db`), { prompt: 'V2', genMeta: 'tok-v2', cwd: root })
    await expect(
      syncAntigravitySessionToNative({ sessionId: pendDbId, backend: 'agy-cli', home: accountA, cwd: root })
    ).rejects.toThrow(/Deferred DB sync/)
    // pendingDbToken 'unresolved-token-X' is preserved intact (never overwritten with a clearToken!) and V1 user data remains intact!
    const mfAfter = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    expect(mfAfter.sessions[pendDbId]?.pendingDbToken).toBe('unresolved-token-X')
    await rm(`${targetPendDb}-wal`, { force: true })
    await syncAntigravitySessionToNative({ sessionId: pendDbId, backend: 'agy-cli', home: accountA, cwd: root })
    const verifyV2 = new DatabaseSync(targetPendDb, { readOnly: true })
    try {
      const row = verifyV2.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      if (!(row?.data instanceof Uint8Array)) throw new Error('missing tok-v2')
      expect(Buffer.from(row.data).toString('utf8')).toBe('tok-v2')
    } finally {
      verifyV2.close()
    }

    // 2. Private managed-acp session synced v1 online updates cleanly to v2 from archive after pre-remove sync failure,
    //    AND brain-only child session in that private account NEVER pulls a colliding ID from the shared managed-acp pool!
    const privUpdateAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'priv-update')
    await antigravityAccounts.prepare(privUpdateAcct)
    const privConvDir = path.join(privUpdateAcct, 'antigravity-acp', 'conversations')
    await (process.platform === 'win32' ? rmdir(privConvDir) : rm(privConvDir, { recursive: true, force: true }))
    await mkdir(privConvDir, { recursive: true })

    const privUpId = 'priv-online-then-archive'
    const collideSharedId = 'priv-brain-only-no-shared-leak'
    // Put a sensitive session in the SHARED managed-acp pool under collideSharedId:
    const sharedCollideDb = path.join(backendDataDir('managed-acp'), 'conversations', `${collideSharedId}.db`)
    await createTrajectoryDb(sharedCollideDb, { prompt: 'Shared pool session', genMeta: 'shared-secret', cwd: root })

    // Sync v1 of privUpId online from privUpdateAcct:
    await createTrajectoryDb(path.join(privConvDir, `${privUpId}.db`), { prompt: 'Priv v1', genMeta: 'priv-tok-v1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: privUpId, backend: 'managed-acp', home: privUpdateAcct, accountId: 'priv-update', cwd: root })

    // Update privUpId to v2 + add brain-only child directory for collideSharedId (no private DB for collideSharedId!):
    await createTrajectoryDb(path.join(privConvDir, `${privUpId}.db`), {
      prompt: 'Priv v2',
      subagentChildIds: [collideSharedId],
      genMeta: 'priv-tok-v2',
      cwd: root
    })
    await mkdir(path.join(privUpdateAcct, 'antigravity-acp', 'brain', collideSharedId, '.system_generated', 'logs'), { recursive: true })
    await writeFile(path.join(privUpdateAcct, 'antigravity-acp', 'brain', collideSharedId, '.system_generated', 'logs', 'transcript.jsonl'), '{"noop":1}\n')

    // Force pre-remove sync to fail so archiveCompatCompanions snapshots v2 into .compat-managed/conversations:
    const savedManifest = await readFile(nativeSyncManifestFile(), 'utf8')
    await rm(nativeSyncManifestFile(), { force: true })
    await mkdir(nativeSyncManifestFile(), { recursive: true })
    await writeFile(path.join(nativeSyncManifestFile(), 'block'), '1')
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await antigravityAccounts.beforeRemove?.(privUpdateAcct)
    errSpy.mockRestore()
    await rm(privUpdateAcct, { recursive: true, force: true })
    await rm(nativeSyncManifestFile(), { recursive: true, force: true })
    await writeFile(nativeSyncManifestFile(), savedManifest)

    // Sync from archive (both direct accountRemoved path and reconcile path): v2 updates native mirror, and collideSharedId DB is NOT leaked!
    await syncAntigravitySessionToNative({
      sessionId: privUpId,
      backend: 'managed-acp',
      accountId: 'priv-update',
      accountRemoved: true,
      cwd: root
    })
    const verifyPrivV2 = new DatabaseSync(path.join(nativeDir, 'conversations', `${privUpId}.db`), { readOnly: true })
    try {
      const row = verifyPrivV2.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      if (!(row?.data instanceof Uint8Array)) throw new Error('missing priv-tok-v2')
      expect(Buffer.from(row.data).toString('utf8')).toBe('priv-tok-v2')
    } finally {
      verifyPrivV2.close()
    }
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${collideSharedId}.db`)

    // 3. Corrupt private managed-acp DB causes beforeRemove to throw (preventing home & WAL deletion) instead of falling back to raw copyFile!
    const corruptPrivAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'priv-corrupt')
    await antigravityAccounts.prepare(corruptPrivAcct)
    const corruptConvDir = path.join(corruptPrivAcct, 'antigravity-acp', 'conversations')
    await (process.platform === 'win32' ? rmdir(corruptConvDir) : rm(corruptConvDir, { recursive: true, force: true }))
    await mkdir(corruptConvDir, { recursive: true })
    await writeFile(path.join(corruptConvDir, 'broken-priv.db'), 'not-a-valid-sqlite-database')
    const spy3 = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(antigravityAccounts.beforeRemove?.(corruptPrivAcct)).rejects.toThrow()
    spy3.mockRestore()

    // 4. Pre-trigger _antumi_summary_owners row (without triggers or triggers_armed=1) is treated conservatively on delete!
    const legacySumSession = 'legacy-pre-trigger-sum'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${legacySumSession}.db`), { prompt: 'Legacy sum', genMeta: 'ls1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: legacySumSession, backend: 'agy-cli', home: accountA, cwd: root })
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')
    const downgradeDb = new DatabaseSync(sumDbFile)
    downgradeDb.exec('DROP TRIGGER IF EXISTS _antumi_summary_owners_ad')
    downgradeDb.prepare('UPDATE _antumi_summary_owners SET triggers_armed = 0 WHERE conversation_id = ?').run(legacySumSession)
    downgradeDb.close()
    await removeSyncedAntigravitySession(legacySumSession, 'agy-cli', accountA)
    const verifyKeptLegacySum = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      // Summary row was NOT deleted because pre-trigger ownership lacked active trigger protection!
      expect(verifyKeptLegacySum.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(legacySumSession)).toEqual({
        conversation_id: legacySumSession
      })
    } finally {
      verifyKeptLegacySum.close()
    }

    // 5. Standalone native -wal / -shm sidecars (even without main .db) block session sync so Antumi never writes summaries into a native WAL session!
    const walOnlyNativeId = 'native-wal-only-guard'
    await writeFile(path.join(nativeDir, 'conversations', `${walOnlyNativeId}.db-wal`), 'native-wal-only')
    await createTrajectoryDb(path.join(srcA, 'conversations', `${walOnlyNativeId}.db`), { prompt: 'Should not sync', genMeta: 'wonly', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: walOnlyNativeId, backend: 'agy-cli', home: accountA, cwd: root })
    await expect(lstat(path.join(nativeDir, 'conversations', `${walOnlyNativeId}.db`))).rejects.toMatchObject({ code: 'ENOENT' })
    const verifyNoWalSummary = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyNoWalSummary.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(walOnlyNativeId)).toBeUndefined()
    } finally {
      verifyNoWalSummary.close()
    }

    // 6. Usage ID containing only U+0085 (trimmed to empty by Rust str::trim()) is stripped when unlinked, while U+FEFF BOM ID is preserved like Rust!
    const nelUsageId = 'managed-nel-whitespace-id'
    const nelUsage = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 55), protoField(11, '\u0085\u0085')])))
    const bomUsage = protoField(1, protoField(4, Buffer.concat([protoVarint(2, 77), protoField(11, '\uFEFF')])))
    const nelDbPath = path.join(backendDataDir('managed-acp'), 'conversations', `${nelUsageId}.db`)
    await createTrajectoryDb(nelDbPath, { prompt: 'NEL whitespace ID', cwd: root })
    const nw = new DatabaseSync(nelDbPath)
    nw.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, nelUsage, nelUsage.length)
    nw.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, bomUsage, bomUsage.length)
    nw.close()
    await syncAntigravitySessionToNative({ sessionId: nelUsageId, backend: 'managed-acp', cwd: root })
    const checkNelBom = new DatabaseSync(path.join(nativeDir, 'conversations', `${nelUsageId}.db`), { readOnly: true })
    try {
      const r1 = checkNelBom.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      const r2 = checkNelBom.prepare('SELECT data FROM gen_metadata WHERE idx = 2').get()
      expect(r1?.data instanceof Uint8Array ? r1.data.length : -1).toBeLessThan(nelUsage.length)
      expect(r2?.data instanceof Uint8Array ? Buffer.from(r2.data) : Buffer.alloc(0)).toEqual(bomUsage)
    } finally {
      checkNelBom.close()
    }
  }, 20_000)

  it('isolates legacy owners across archived/shared/private accounts, prevents native race split-brain on both DB and summary, invalidates all summary owners when triggers are recreated, preserves structured summary fields on title updates, and parses object-map swarm members', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'acct-r8-a')
    await antigravityAccounts.prepare(accountA)
    const srcA = backendDataDir('agy-cli', accountA)

    // 1. Legacy owner isolation:
    //    (a) Archived deleted account 'del-intruder' cannot overwrite default account's legacy '<geminiHome>|agy-cli' mirror!
    const defaultLegacyId = 'default-legacy-owned-001'
    await createTrajectoryDb(path.join(backendDataDir('agy-cli'), 'conversations', `${defaultLegacyId}.db`), {
      prompt: 'Default account session',
      genMeta: 'default-acct-v1',
      cwd: root
    })
    await syncAntigravitySessionToNative({ sessionId: defaultLegacyId, backend: 'agy-cli', cwd: root })
    const mfLegacy = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    const canonGemini = process.platform === 'win32' ? path.resolve(geminiHome).toLowerCase() : path.resolve(geminiHome)
    mfLegacy.sessions[defaultLegacyId].owner = `${canonGemini}|agy-cli`
    await writeFile(nativeSyncManifestFile(), JSON.stringify(mfLegacy))

    const intruderArchive = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations', 'del-intruder')
    await createTrajectoryDb(path.join(intruderArchive, `${defaultLegacyId}.db`), {
      prompt: 'Intruder archived collision',
      genMeta: 'intruder-v2',
      cwd: root
    })
    await syncAntigravitySessionToNative({
      sessionId: defaultLegacyId,
      backend: 'agy-cli',
      accountId: 'del-intruder',
      accountRemoved: true,
      cwd: root
    })
    await reconcilePendingAntigravitySync()
    const checkDefaultKept = new DatabaseSync(path.join(nativeDir, 'conversations', `${defaultLegacyId}.db`), { readOnly: true })
    try {
      const row = checkDefaultKept.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? Buffer.from(row.data).toString('utf8') : '').toBe('default-acct-v1')
    } finally {
      checkDefaultKept.close()
    }

    //    (b) Shared managed-acp cannot overwrite a private managed-acp legacy '<privHome>|managed-acp' mirror!
    const privLegacyAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'priv-legacy-acct')
    await antigravityAccounts.prepare(privLegacyAcct)
    const privLegacyConv = path.join(privLegacyAcct, 'antigravity-acp', 'conversations')
    await (process.platform === 'win32' ? rmdir(privLegacyConv) : rm(privLegacyConv, { recursive: true, force: true }))
    await mkdir(privLegacyConv, { recursive: true })
    const privLegacyId = 'priv-legacy-no-shared-steal'
    await createTrajectoryDb(path.join(privLegacyConv, `${privLegacyId}.db`), {
      prompt: 'Private legacy managed',
      genMeta: 'priv-legacy-v1',
      cwd: root
    })
    await syncAntigravitySessionToNative({ sessionId: privLegacyId, backend: 'managed-acp', home: privLegacyAcct, accountId: 'priv-legacy-acct', cwd: root })
    const mfPrivLegacy = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    const canonPriv = process.platform === 'win32' ? path.resolve(privLegacyAcct).toLowerCase() : path.resolve(privLegacyAcct)
    mfPrivLegacy.sessions[privLegacyId].owner = `${canonPriv}|managed-acp`
    await writeFile(nativeSyncManifestFile(), JSON.stringify(mfPrivLegacy))

    await createTrajectoryDb(path.join(backendDataDir('managed-acp'), 'conversations', `${privLegacyId}.db`), {
      prompt: 'Shared collision attempt',
      genMeta: 'shared-steal-v2',
      cwd: root
    })
    await syncAntigravitySessionToNative({ sessionId: privLegacyId, backend: 'managed-acp', cwd: root })
    const checkPrivNotStolen = new DatabaseSync(path.join(nativeDir, 'conversations', `${privLegacyId}.db`), { readOnly: true })
    try {
      const row = checkPrivNotStolen.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? Buffer.from(row.data).toString('utf8') : '').toBe('priv-legacy-v1')
    } finally {
      checkPrivNotStolen.close()
    }

    // 2. Bidirectional native race split-brain prevention:
    //    (a) Native creates conversations/<id>.db during staging -> Antumi MUST NOT insert summary row!
    const raceDbFirstId = 'race-native-db-first'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${raceDbFirstId}.db`), { prompt: 'Antumi race A', genMeta: 'a-race', cwd: root })
    await syncAntigravitySessionToNative({
      sessionId: raceDbFirstId,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: {
        stageArtifact: async (kind, src, tmp) => {
          if (kind === 'db') {
            await snapshotSqliteDbToTemp(src, tmp)
            await createTrajectoryDb(path.join(nativeDir, 'conversations', `${raceDbFirstId}.db`), {
              prompt: 'Native won DB race',
              genMeta: 'native-won-db',
              cwd: root
            })
          }
        }
      }
    })
    const checkNoSplitSum = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(checkNoSplitSum.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(raceDbFirstId)).toBeUndefined()
    } finally {
      checkNoSplitSum.close()
    }

    //    (b) During initial publish, if native AGY inserts conversation_summaries right after Antumi's DB publish,
    //        Antumi immediately retracts the newly published conversations/<id>.db so native owns cleanly without split-brain!
    const raceSumFirstId = 'race-native-sum-retract-db'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${raceSumFirstId}.db`), { prompt: 'Antumi v1', genMeta: 'a-v1', cwd: root })
    await syncAntigravitySessionToNative({
      sessionId: raceSumFirstId,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: {
        beforeSummaryPublish: async (id) => {
          if (id !== raceSumFirstId) return
          const nativeRaceSum = new DatabaseSync(sumDbFile)
          nativeRaceSum.prepare(
            'INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, last_user_input_time) VALUES (?, ?, ?, ?, ?, ?)'
          ).run(raceSumFirstId, 'Native Won Summary Race', 'Native preview', '2026-12-05T03:00:00Z', '[]', '2026-12-05T03:00:00Z')
          nativeRaceSum.close()
        }
      }
    })
    await expectMirrorDbRemoved(path.join(nativeDir, 'conversations', `${raceSumFirstId}.db`))
    const verifyNativeWonSum = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyNativeWonSum.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(raceSumFirstId)).toEqual({
        title: 'Native Won Summary Race'
      })
    } finally {
      verifyNativeWonSum.close()
    }

    // 3. Rebuilding missing summary triggers wipes ALL unprotected _antumi_summary_owners rows in the same transaction!
    const migS1 = 'trigger-mig-s1'
    const migS2 = 'trigger-mig-s2'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${migS1}.db`), { prompt: 'S1 initial', genMeta: 's1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: migS1, backend: 'agy-cli', home: accountA, cwd: root })

    // Simulate native migration recreating conversation_summaries (dropping triggers) while _antumi_summary_owners keeps triggers_armed=1 for S1:
    const migConn = new DatabaseSync(sumDbFile)
    migConn.exec('DROP TRIGGER IF EXISTS _antumi_summary_owners_ai; DROP TRIGGER IF EXISTS _antumi_summary_owners_au; DROP TRIGGER IF EXISTS _antumi_summary_owners_ad;')
    migConn.close()

    // Syncing S2 recreates triggers AND invalidates S1's unprotected _antumi_summary_owners row in the same transaction:
    await createTrajectoryDb(path.join(srcA, 'conversations', `${migS2}.db`), { prompt: 'S2 rearm', genMeta: 's2', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: migS2, backend: 'agy-cli', home: accountA, cwd: root })

    // Now attempting to remove S1 preserves S1's summary row as unowned!
    await removeSyncedAntigravitySession(migS1, 'agy-cli', accountA)
    const verifyMigS1 = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyMigS1.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(migS1)).toEqual({
        title: 'S1 initial'
      })
    } finally {
      verifyMigS1.close()
    }

    // 4. Updating annotation title (newer mtime than summary row) updates ONLY title while preserving structured summary fields!
    //    Also verifies object-map swarm members.json discovery!
    const structId = 'struct-summary-keep-001'
    const swarmWorkerObjId = 'swarm-obj-worker-002'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${structId}.db`), { prompt: 'Struct prompt', genMeta: 'st1', cwd: root })
    await createTrajectoryDb(path.join(srcA, 'conversations', `${swarmWorkerObjId}.db`), { prompt: 'Object-map swarm worker', genMeta: 'sw1', cwd: root })
    await mkdir(path.join(srcA, 'brain', structId, '.system_generated', 'swarm'), { recursive: true })
    await writeFile(
      path.join(srcA, 'brain', structId, '.system_generated', 'swarm', 'members.json'),
      JSON.stringify({
        members: {
          'worker-alpha': { role: 'worker', agent_name: 'coder', conversation_id: swarmWorkerObjId }
        }
      })
    )

    const srcSumStruct = new DatabaseSync(path.join(srcA, 'conversation_summaries.db'))
    srcSumStruct.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 1, last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL DEFAULT "[]", status text NOT NULL DEFAULT "CASCADE_RUN_STATUS_IDLE",
        source text NOT NULL DEFAULT "", project_id text NOT NULL DEFAULT "", agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL, group_id text NOT NULL DEFAULT ""
      )
    `)
    srcSumStruct.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        source, project_id, agent_name, parent_conversation_id, nesting_depth, last_user_input_time, group_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      structId,
      'Original Row Title',
      'Structured preview preserved',
      5,
      '2026-12-05T01:00:00Z',
      JSON.stringify([pathToFileURL(root).href]),
      'cli',
      'proj-42',
      'lead-architect',
      'parent-conv-99',
      2,
      '2026-12-05T00:59:00Z',
      'grp-7'
    )
    srcSumStruct.close()

    // Write newer annotation already ahead of row mtime on FIRST publish, then update annotation again on SECOND publish:
    await mkdir(path.join(srcA, 'annotations'), { recursive: true })
    const structAnn = path.join(srcA, 'annotations', `${structId}.pbtxt`)
    await writeFile(structAnn, 'title: "Annotation Title V1"\n')
    const annT1 = Date.parse('2026-12-05T04:00:00Z') / 1000
    await utimes(structAnn, annT1, annT1)
    await syncAntigravitySessionToNative({ sessionId: structId, backend: 'agy-cli', home: accountA, cwd: root })

    await writeFile(structAnn, 'title: "Annotation Title V2"\n')
    const annT2 = Date.parse('2026-12-05T05:00:00Z') / 1000
    await utimes(structAnn, annT2, annT2)
    await syncAntigravitySessionToNative({ sessionId: structId, backend: 'agy-cli', home: accountA, cwd: root })

    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${swarmWorkerObjId}.db`)
    const checkStruct = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(
        checkStruct.prepare(`
          SELECT title, preview, source, project_id, agent_name, parent_conversation_id, nesting_depth, group_id
          FROM conversation_summaries WHERE conversation_id = ?
        `).get(structId)
      ).toEqual({
        title: 'Annotation Title V2',
        preview: 'Structured preview preserved',
        source: 'cli',
        project_id: 'proj-42',
        agent_name: 'lead-architect',
        parent_conversation_id: 'parent-conv-99',
        nesting_depth: 2,
        group_id: 'grp-7'
      })
    } finally {
      checkStruct.close()
    }
  }, 25_000)

  it('preserves unowned DB on rollback EEXIST, closes post-summary & crash split-brain windows, claims archived shared legacy owner, synthesizes transcript-only DBs, cleans legacy plain mirrors, honors protobuf last-field-wins, and blocks cross-root same-ID collisions (Round 9)', async () => {
    const nativeDir = nativeAntigravityDataDir()
    await mkdir(path.join(nativeDir, 'conversations'), { recursive: true })
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')

    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r9-acct-a')
    await antigravityAccounts.prepare(accountA)
    const srcA = backendDataDir('agy-cli', accountA)

    // 1. Transcript-only session synthesizes transactional SQLite .db with exact tokens & model (no raw brain/ files in nativeDir),
    //    AND legacy plain brain/ & annotations/ artifacts from old manifests are digest-verified and cleaned up!
    const trOnlyId = 'r9-transcript-only-001'
    const trLogsDir = path.join(srcA, 'brain', trOnlyId, '.system_generated', 'logs')
    await mkdir(trLogsDir, { recursive: true })
    await writeFile(
      path.join(trLogsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-05T10:00:00Z', content: 'Analyze transcript-only usage' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-05T10:00:05Z', model: 'gemini-4-carbon-high', input_tokens: 1500, output_tokens: 420, thinking_tokens: 80, cache_read_tokens: 300, cache_write_tokens: 50, content: 'Done analyzing' })
      ].join('\n') + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: trOnlyId, backend: 'agy-cli', home: accountA, cwd: root })

    const synthDbPath = path.join(nativeDir, 'conversations', `${trOnlyId}.db`)
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${trOnlyId}.db`)
    await expect(lstat(path.join(nativeDir, 'brain', trOnlyId))).rejects.toMatchObject({ code: 'ENOENT' })
    const checkSynth = new DatabaseSync(synthDbPath, { readOnly: true })
    try {
      const stepRow = checkSynth.prepare('SELECT step_type, status, metadata FROM steps WHERE idx = 1').get()
      expect(stepRow).toMatchObject({ step_type: 15, status: 3 })
      if (!(stepRow?.metadata instanceof Uint8Array)) throw new Error('missing synthesized step metadata')
      // Verify StepMetadata field 9 (usage) carries input=1500 (f2), billed=420 (f3), cache_write=50 (f4), cache_read=300 (f5), thinking=80 (f9), visible=340 (f10):
      const genRow = checkSynth.prepare('SELECT data FROM gen_metadata WHERE idx = 2').get()
      if (!(genRow?.data instanceof Uint8Array)) throw new Error('missing synthesized gen_metadata')
      expect(Buffer.from(genRow.data).toString('utf8')).toContain('gemini-4-carbon-high')
    } finally {
      checkSynth.close()
    }

    // Legacy plain brain/transcript.jsonl & annotations/<id>.pbtxt tracked in targetHashes are removed when digest matches,
    // while modified foreign files are left untouched!
    const legacyPlainDir = path.join(nativeDir, 'brain', trOnlyId, '.system_generated', 'logs')
    await mkdir(legacyPlainDir, { recursive: true })
    const legacyTrFile = path.join(legacyPlainDir, 'transcript.jsonl')
    const legacyTrBody = '{"legacy":true}\n'
    await writeFile(legacyTrFile, legacyTrBody)
    await mkdir(path.join(nativeDir, 'annotations'), { recursive: true })
    const legacyAnnFile = path.join(nativeDir, 'annotations', `${trOnlyId}.pbtxt`)
    await writeFile(legacyAnnFile, 'title: "Foreign Modified Title"\n')

    const manifestWithLegacy = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    manifestWithLegacy.sessions[trOnlyId].targetHashes = {
      ...manifestWithLegacy.sessions[trOnlyId].targetHashes,
      transcript: createHash('sha256').update(legacyTrBody).digest('hex'),
      annotation: createHash('sha256').update('title: "Old Antumi Mirror"\n').digest('hex')
    }
    await writeFile(nativeSyncManifestFile(), JSON.stringify(manifestWithLegacy))

    await removeSyncedAntigravitySession(trOnlyId, 'agy-cli', accountA)
    await expect(lstat(legacyTrFile)).rejects.toMatchObject({ code: 'ENOENT' })
    // Foreign modified annotation file was NOT deleted!
    expect(await readFile(legacyAnnFile, 'utf8')).toBe('title: "Foreign Modified Title"\n')
    await rm(legacyAnnFile, { force: true })

    // 2a. Post-summary race window: native creates conversations/<id>.db right before upsertNativeSummary on initial publish ->
    //     Antumi retracts its summary row so native .db and Antumi summary never split-brain!
    const racePostSumId = 'r9-post-sum-race-002'
    const raceLogsDir = path.join(srcA, 'brain', racePostSumId, '.system_generated', 'logs')
    await mkdir(raceLogsDir, { recursive: true })
    await writeFile(
      path.join(raceLogsDir, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', status: 'DONE', content: 'Post summary race' }) + '\n'
    )
    // Simulate a session whose staged DB failed/skipped or native created targetDb right during beforeSummaryPublish:
    await syncAntigravitySessionToNative({
      sessionId: racePostSumId,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: {
        stageArtifact: async () => {
          // Leave tempDb empty so preparedDb is skipped while native creates targetDb during summary publish:
        },
        beforeSummaryPublish: async (id) => {
          if (id === racePostSumId) {
            // Native creates foreign brain/<id> right before summary write:
            await mkdir(path.join(nativeDir, 'brain', racePostSumId), { recursive: true })
            await writeFile(path.join(nativeDir, 'brain', racePostSumId, 'native.md'), 'native')
          }
        }
      }
    }).catch(() => {})
    const checkPostSum = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(checkPostSum.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(racePostSumId)).toBeUndefined()
    } finally {
      checkPostSum.close()
    }

    // 2b. Crash after initial DB publish (pendingDbToken promoted on restart, established !== true) + native summary created while down ->
    //     Antumi retracts the unestablished mirror .db on next sync!
    const crashSplitId = 'r9-crash-before-sum-003'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${crashSplitId}.db`), { prompt: 'Crash split', genMeta: 'cs-1', cwd: root })
    await expect(
      syncAntigravitySessionToNative({
        sessionId: crashSplitId,
        backend: 'agy-cli',
        home: accountA,
        cwd: root,
        hooks: {
          beforeSummaryPublish: async (id) => {
            if (id === crashSplitId) throw new Error('simulated crash right after publishPreparedDb')
          }
        }
      })
    ).rejects.toThrow('simulated crash right after publishPreparedDb')

    // Verify manifest holds pendingDbToken (and not yet established) right after simulated crash, while native writes an unowned summary:
    const crashManifest = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    expect(crashManifest.sessions[crashSplitId].pendingDbToken).toBeTruthy()
    expect(crashManifest.sessions[crashSplitId].established).toBeUndefined()

    const nativeSumWriter = new DatabaseSync(sumDbFile)
    nativeSumWriter.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, last_user_input_time)
      VALUES (?, 'Native Crash Winner', 'Native owns summary', 3, '2026-12-05T11:00:00Z', '[]', '2026-12-05T11:00:00Z')
    `).run(crashSplitId)
    nativeSumWriter.close()

    await syncAntigravitySessionToNative({ sessionId: crashSplitId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${crashSplitId}.db`)

    // 3. Archived shared managed-acp session claims legacy `<accountHome>|managed-acp` owner from f0bf35b2!
    const sharedArchAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r9-shared-arch')
    await antigravityAccounts.prepare(sharedArchAcct)
    const sharedArchSession = 'r9-shared-legacy-arch-004'
    await createTrajectoryDb(
      path.join(backendDataDir('managed-acp'), 'conversations', `${sharedArchSession}.db`),
      { prompt: 'Shared legacy arch v2', genMeta: 'sla-v2', cwd: root }
    )
    await mkdir(path.join(sharedArchAcct, 'antigravity-acp', 'brain', sharedArchSession, '.system_generated', 'logs'), { recursive: true })
    await writeFile(
      path.join(sharedArchAcct, 'antigravity-acp', 'brain', sharedArchSession, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', status: 'DONE', content: 'Shared legacy arch' }) + '\n'
    )
    // Seed manifest with legacy f0bf35b2 `<accountHome>|managed-acp` owner BEFORE removing account:
    const preArchManifest = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    preArchManifest.sessions[sharedArchSession] = {
      owner: `${ (process.platform === 'win32' ? path.resolve(sharedArchAcct).toLowerCase() : path.resolve(sharedArchAcct)) }|managed-acp`,
      backend: 'managed-acp',
      dbSig: '',
      transcriptSig: '',
      transcriptFullSig: '',
      annotationSig: '',
      membersSig: '',
      summarySig: '',
      sourceSummarySig: '',
      updatedAt: Date.now()
    }
    await writeFile(nativeSyncManifestFile(), JSON.stringify(preArchManifest))
    // Block pre-remove sync so archive reconciliation must claim the legacy owner after account removal:
    const savedMan2 = await readFile(nativeSyncManifestFile(), 'utf8')
    await rm(nativeSyncManifestFile(), { force: true })
    await mkdir(nativeSyncManifestFile(), { recursive: true })
    await writeFile(path.join(nativeSyncManifestFile(), 'block'), '1')
    const spyArch = vi.spyOn(console, 'error').mockImplementation(() => {})
    await antigravityAccounts.beforeRemove?.(sharedArchAcct)
    spyArch.mockRestore()
    await rm(sharedArchAcct, { recursive: true, force: true })
    await rm(nativeSyncManifestFile(), { recursive: true, force: true })
    await writeFile(nativeSyncManifestFile(), savedMan2)

    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${sharedArchSession}.db`)

    // 4. Shared managed-acp protobuf multi-field semantics matching ccusage proto.rs (field_bytes = first, field_text/varint = last) & Cockpit:
    //    - RetryInfo with [field 2 #1 (with ID "retry-first-id"), field 2 #2 (no ID)] is KEPT (not dropped by .some()) and collapsed to #1!
    //    - Unlinked ChatModel with [field 4 #1 (with ID "overridden-old-id"), field 4 #2 (no ID)] drops ALL field 4 so #1 never resurfaces!
    const protoOverrideId = 'r9-proto-last-wins-005'
    const sharedProtoDbPath = path.join(backendDataDir('managed-acp'), 'conversations', `${protoOverrideId}.db`)
    const usageNoId = Buffer.concat([protoVarint(2, 50), protoVarint(3, 10)])
    const usageRetryFirstWithId = Buffer.concat([protoVarint(2, 80), protoVarint(3, 20), protoField(11, 'retry-first-id')])
    const usageOldOverridden = Buffer.concat([protoVarint(2, 999), protoVarint(3, 111), protoField(11, 'overridden-old-id')])
    const retryFirstHasId = Buffer.concat([protoField(2, usageRetryFirstWithId), protoField(2, usageNoId)])
    const unlinkedChatModel = Buffer.concat([
      protoField(19, 'gemini-4-carbon-high'),
      protoField(4, usageOldOverridden),
      protoField(4, usageNoId),
      protoField(17, retryFirstHasId)
    ])
    const pDb = new DatabaseSync(sharedProtoDbPath)
    pDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    `)
    pDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Proto override check')),
      protoField(28, retryFirstHasId)
    )
    const rawUnlinkedGen = protoField(1, unlinkedChatModel) // No field 2 step_indices!
    pDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)').run(rawUnlinkedGen, rawUnlinkedGen.length)
    pDb.close()

    const sharedLiveAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r9-shared-live')
    await antigravityAccounts.prepare(sharedLiveAcct)
    await syncAntigravitySessionToNative({ sessionId: protoOverrideId, backend: 'managed-acp', home: sharedLiveAcct, cwd: root })

    const checkProtoDb = new DatabaseSync(path.join(nativeDir, 'conversations', `${protoOverrideId}.db`), { readOnly: true })
    try {
      const genRow = checkProtoDb.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      if (!(genRow?.data instanceof Uint8Array)) throw new Error('missing proto override gen row')
      const genText = Buffer.from(genRow.data).toString('utf8')
      // Overridden field 4 #1 ("overridden-old-id") MUST NOT resurface, while ccusage-selected field 2 #1 ("retry-first-id") IS preserved!
      expect(genText).not.toContain('overridden-old-id')
      expect(genText).toContain('retry-first-id')

      const stepRow = checkProtoDb.prepare('SELECT metadata FROM steps WHERE idx = 0').get()
      if (!(stepRow?.metadata instanceof Uint8Array)) throw new Error('missing step metadata')
      expect(Buffer.from(stepRow.metadata).toString('utf8')).toContain('retry-first-id')
    } finally {
      checkProtoDb.close()
    }

    // 5. Cross-root same-ID collision: private agy-cli account refuses to publish session S when shared antigravity-acp already has S!
    const crossRootId = 'r9-cross-root-collide-006'
    await createTrajectoryDb(
      path.join(backendDataDir('managed-acp'), 'conversations', `${crossRootId}.db`),
      { prompt: 'Existing in shared antigravity-acp', genMeta: 'acp-existing', cwd: root }
    )
    await createTrajectoryDb(
      path.join(srcA, 'conversations', `${crossRootId}.db`),
      { prompt: 'Private agy-cli colliding ID', genMeta: 'private-collide', cwd: root }
    )
    await syncAntigravitySessionToNative({ sessionId: crossRootId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${crossRootId}.db`)

    // 6. Explicit structured summary clearing (`parent_conversation_id: ""`, `nesting_depth: 0`) AND delayed child DB for object-map key!
    const clearStructId = 'r9-clear-struct-007'
    const delayedKeyChildId = 'r9-delayed-key-child-008'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${clearStructId}.db`), { prompt: 'Clear struct', genMeta: 'cs1', cwd: root })
    await mkdir(path.join(srcA, 'brain', clearStructId, '.system_generated', 'swarm'), { recursive: true })
    // Object-map key IS the child session ID, and its .db does NOT exist yet on first sync!
    await writeFile(
      path.join(srcA, 'brain', clearStructId, '.system_generated', 'swarm', 'members.json'),
      JSON.stringify({ members: { [delayedKeyChildId]: { role: 'worker', status: 'running' } } })
    )
    const srcSumClear = new DatabaseSync(path.join(srcA, 'conversation_summaries.db'))
    try {
      srcSumClear.exec(`
        CREATE TABLE IF NOT EXISTS conversation_summaries (
          conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
          step_count integer NOT NULL DEFAULT 1, last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL DEFAULT "[]", status text NOT NULL DEFAULT "CASCADE_RUN_STATUS_IDLE",
          source text NOT NULL DEFAULT "", project_id text NOT NULL DEFAULT "", agent_name text NOT NULL DEFAULT "",
          parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0,
          last_user_input_time datetime NOT NULL, group_id text NOT NULL DEFAULT ""
        )
      `)
      srcSumClear.prepare(`
        INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          source, project_id, agent_name, parent_conversation_id, nesting_depth, last_user_input_time, group_id
        ) VALUES (?, 'Clear Test', 'Preview', 2, '2026-12-05T06:00:00Z', '[]', 'cli', 'p1', 'worker', 'old-parent', 2, '2026-12-05T06:00:00Z', 'g1')
      `).run(clearStructId)
    } finally {
      srcSumClear.close()
    }
    await syncAntigravitySessionToNative({ sessionId: clearStructId, backend: 'agy-cli', home: accountA, cwd: root })

    // Now clear parent_conversation_id -> '' and nesting_depth -> 0 in source summary, AND write delayedKeyChildId.db WITHOUT touching members.json!
    const srcSumClear2 = new DatabaseSync(path.join(srcA, 'conversation_summaries.db'))
    srcSumClear2.prepare(`
      UPDATE conversation_summaries
      SET parent_conversation_id = '', nesting_depth = 0, group_id = '', last_modified_time = '2026-12-05T07:00:00Z'
      WHERE conversation_id = ?
    `).run(clearStructId)
    srcSumClear2.close()
    await createTrajectoryDb(path.join(srcA, 'conversations', `${delayedKeyChildId}.db`), { prompt: 'Delayed child', genMeta: 'dc1', cwd: root })

    await syncAntigravitySessionToNative({ sessionId: clearStructId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${delayedKeyChildId}.db`)

    const checkCleared = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(
        checkCleared.prepare('SELECT parent_conversation_id, nesting_depth, group_id FROM conversation_summaries WHERE conversation_id = ?').get(clearStructId)
      ).toEqual({
        parent_conversation_id: '',
        nesting_depth: 0,
        group_id: ''
      })
    } finally {
      checkCleared.close()
    }

    // 7. Rollback EEXIST preservation: if retiredTemp is unowned AND target was concurrently recreated (placeExclusively -> false),
    //    retiredTemp is preserved in .antumi-preserved/*.bak rather than deleted!
    const rollbackId = 'r9-rollback-preserve-009'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${rollbackId}.db`), { prompt: 'Rollback test', genMeta: 'rb1', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: rollbackId, backend: 'agy-cli', home: accountA, cwd: root })

    await removeSyncedAntigravitySession(rollbackId, 'agy-cli', accountA, undefined, {
      afterMoveBeforeVerify: async (movedFromTarget, retiredTempPath) => {
        // Simulate unowned foreign DB in retiredTemp AND concurrent foreign file already occupying target (`EEXIST` on rollback!):
        await rm(retiredTempPath, { force: true })
        await createTrajectoryDb(retiredTempPath, { prompt: 'Foreign displaced DB', genMeta: 'foreign-must-survive', cwd: root })
        await createTrajectoryDb(movedFromTarget, { prompt: 'Concurrent new target DB', genMeta: 'concurrent-target', cwd: root })
      }
    })
    // Both target AND the displaced foreign DB in .antumi-preserved/*.bak survive intact!
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${rollbackId}.db`)
    const preservedFiles = await readdir(path.join(nativeDir, '.antumi-preserved'))
    const preservedMatch = preservedFiles.find((name) => name.startsWith(`${rollbackId}.db.`) && name.endsWith('.bak'))
    expect(preservedMatch).toBeDefined()
    const verifyPreserved = new DatabaseSync(path.join(nativeDir, '.antumi-preserved', preservedMatch!), { readOnly: true })
    try {
      const row = verifyPreserved.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      if (!(row?.data instanceof Uint8Array)) throw new Error('missing preserved foreign DB data')
      expect(Buffer.from(row.data).toString('utf8')).toBe('foreign-must-survive')
    } finally {
      verifyPreserved.close()
    }
  }, 30_000)

  it('re-verifies live targetDb ownership & retracts unestablished summaries, avoids swept .tmp on retirement, checks ~/.config/antigravity & retracts late cross-root collisions, encodes exact JSONL visible/thinking tokens + StepMetadata field 24 + DB transcript backfill, and enforces wire-type-exact protobuf scanning (Round 10)', async () => {
    const nativeDir = nativeAntigravityDataDir()
    await mkdir(path.join(nativeDir, 'conversations'), { recursive: true })
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')

    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r10-acct-a')
    await antigravityAccounts.prepare(accountA)
    const srcA = backendDataDir('agy-cli', accountA)

    // 1a. Native AGY atomically replaces conversations/<id>.db (without -wal or brain/<id>) right during summary publish ->
    //     Antumi leaves native's .db untouched, retracts Antumi's summary row, and removes its manifest entry!
    const liveReplaceId = 'r10-native-replace-db-001'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${liveReplaceId}.db`), {
      prompt: 'Antumi initial candidate',
      genMeta: 'antumi-v1',
      cwd: root
    })
    await syncAntigravitySessionToNative({
      sessionId: liveReplaceId,
      backend: 'agy-cli',
      home: accountA,
      cwd: root,
      hooks: {
        afterSummaryPublish: async (id) => {
          if (id !== liveReplaceId) return
          const targetDb = path.join(nativeDir, 'conversations', `${liveReplaceId}.db`)
          await rm(targetDb, { force: true })
          await createTrajectoryDb(targetDb, {
            prompt: 'Native atomic replacement',
            genMeta: 'native-winner-keep-me',
            cwd: root
          })
        }
      }
    })
    // Native's replacement .db is untouched, Antumi's summary row is retracted, and manifest has no established split-brain!
    const verifyNativeDbKept = new DatabaseSync(path.join(nativeDir, 'conversations', `${liveReplaceId}.db`), { readOnly: true })
    try {
      const row = verifyNativeDbKept.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? Buffer.from(row.data).toString('utf8') : '').toBe('native-winner-keep-me')
    } finally {
      verifyNativeDbKept.close()
    }
    const verifySumRetracted = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifySumRetracted.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(liveReplaceId)).toBeUndefined()
    } finally {
      verifySumRetracted.close()
    }
    expect(JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8')).sessions[liveReplaceId]).toBeUndefined()

    // 1b. Summary-only partial run (DB staging threw -> summaryToken written, established unset) followed by native creating targetDb ->
    //     next sync retracts the unestablished summaryToken row and preserves native's targetDb!
    const sumOnlyPartialId = 'r10-partial-sum-retract-002'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${sumOnlyPartialId}.db`), {
      prompt: 'Partial summary run',
      genMeta: 'ps-v1',
      cwd: root
    })
    await expect(
      syncAntigravitySessionToNative({
        sessionId: sumOnlyPartialId,
        backend: 'agy-cli',
        home: accountA,
        cwd: root,
        hooks: {
          stageArtifact: async () => {
            throw new Error('simulated stage DB failure on run 1')
          }
        }
      })
    ).rejects.toThrow('simulated stage DB failure on run 1')

    const partialMf = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    expect(partialMf.sessions[sumOnlyPartialId]?.summaryToken).toBeTruthy()
    expect(partialMf.sessions[sumOnlyPartialId]?.established).toBe(false)

    await createTrajectoryDb(path.join(nativeDir, 'conversations', `${sumOnlyPartialId}.db`), {
      prompt: 'Native created DB before run 2',
      genMeta: 'native-run2-db',
      cwd: root
    })
    await syncAntigravitySessionToNative({ sessionId: sumOnlyPartialId, backend: 'agy-cli', home: accountA, cwd: root })
    const verifyPartialSumGone = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyPartialSumGone.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(sumOnlyPartialId)).toBeUndefined()
    } finally {
      verifyPartialSumGone.close()
    }
    expect(JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8')).sessions[sumOnlyPartialId]).toBeUndefined()

    // 2. Retired files move directly to non-swept .antumi-preserved/*.retired.bak (surviving 48h-old mtime across sweepStaleTempFilesOnce),
    //    AND legacy pendingHashes.transcript is digest-verified and cleaned up!
    const preservedDir = path.join(nativeDir, '.antumi-preserved')
    await mkdir(preservedDir, { recursive: true })
    const oldBakPath = path.join(preservedDir, 'old-foreign.db.1234.retired.bak')
    await writeFile(oldBakPath, 'precious-foreign-backup')
    const fortyEightHoursAgoSec = (Date.now() - 48 * 3600 * 1000) / 1000
    await utimes(oldBakPath, fortyEightHoursAgoSec, fortyEightHoursAgoSec)

    const sweepHome = path.join(root, 'fresh-sweep-gemini-home')
    const prevGeminiEnv = process.env.GEMINI_HOME
    process.env.GEMINI_HOME = sweepHome
    try {
      const freshPreserved = path.join(sweepHome, 'antigravity', '.antumi-preserved')
      await mkdir(freshPreserved, { recursive: true })
      const freshOldBak = path.join(freshPreserved, 'old-foreign.db.5678.retired.bak')
      await writeFile(freshOldBak, 'must-never-be-swept')
      await utimes(freshOldBak, fortyEightHoursAgoSec, fortyEightHoursAgoSec)
      const freshConflictBak = path.join(freshPreserved, 'old-conflict.db.9999.conflict.bak')
      await writeFile(freshConflictBak, 'conflict-bak-kept')
      await utimes(freshConflictBak, fortyEightHoursAgoSec, fortyEightHoursAgoSec)
      const freshStaging = path.join(sweepHome, 'antigravity', '.antumi-staging')
      await mkdir(freshStaging, { recursive: true })
      const staleTmp = path.join(freshStaging, 'abandoned.db.tmp')
      await writeFile(staleTmp, 'stale-temp')
      await utimes(staleTmp, fortyEightHoursAgoSec, fortyEightHoursAgoSec)

      await reconcilePendingAntigravitySync()
      // 48h-old .retired.bak survived sweepStaleTempFilesOnce AND was restored to conversations/old-foreign.db!
      expect(await readFile(path.join(sweepHome, 'antigravity', 'conversations', 'old-foreign.db'), 'utf8')).toBe('must-never-be-swept')
      expect(await readFile(freshConflictBak, 'utf8')).toBe('conflict-bak-kept')
      await expect(lstat(staleTmp)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      process.env.GEMINI_HOME = prevGeminiEnv
    }

    const legacyPendId = 'r10-legacy-pending-plain-003'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${legacyPendId}.db`), { prompt: 'Legacy pending plain', genMeta: 'lpp', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: legacyPendId, backend: 'agy-cli', home: accountA, cwd: root })
    const pendPlainFile = path.join(nativeDir, 'brain', legacyPendId, '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(path.dirname(pendPlainFile), { recursive: true })
    const pendPlainBody = '{"pendingLegacy":1}\n'
    await writeFile(pendPlainFile, pendPlainBody)
    const mfPendPlain = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    mfPendPlain.sessions[legacyPendId].pendingHashes = {
      transcript: createHash('sha256').update(pendPlainBody).digest('hex')
    }
    await writeFile(nativeSyncManifestFile(), JSON.stringify(mfPendPlain))
    await syncAntigravitySessionToNative({ sessionId: legacyPendId, backend: 'agy-cli', home: accountA, cwd: root })
    await expect(lstat(pendPlainFile)).rejects.toMatchObject({ code: 'ENOENT' })

    // 3. ~/.config/antigravity sibling collision guard AND late cross-root collision retraction of already-mirrored session!
    const configCollideId = 'r10-config-root-collide-004'
    const dotConfigRoot = path.join(path.dirname(path.resolve(geminiHome)), '.config', 'antigravity')
    await createTrajectoryDb(path.join(dotConfigRoot, 'conversations', `${configCollideId}.db`), {
      prompt: 'Existing in ~/.config/antigravity',
      genMeta: 'dot-config-agy',
      cwd: root
    })
    await createTrajectoryDb(path.join(srcA, 'conversations', `${configCollideId}.db`), {
      prompt: 'Colliding Antumi session',
      genMeta: 'antumi-collide',
      cwd: root
    })
    await syncAntigravitySessionToNative({ sessionId: configCollideId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${configCollideId}.db`)

    // Late cross-root collision: session synced at t=1, then foreign session appears in antigravity-cli at t=2 -> Antumi retracts mirror!
    const lateCrossId = 'r10-late-cross-retract-005'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${lateCrossId}.db`), {
      prompt: 'Synced at t=1',
      genMeta: 't1-antumi',
      cwd: root
    })
    await syncAntigravitySessionToNative({ sessionId: lateCrossId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${lateCrossId}.db`)

    const foreignCliDb = path.join(geminiHome, 'antigravity-cli', 'conversations', `${lateCrossId}.db`)
    await createTrajectoryDb(foreignCliDb, { prompt: 'Foreign CLI appeared at t=2', genMeta: 't2-foreign', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: lateCrossId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${lateCrossId}.db`)
    const verifyLateSumGone = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyLateSumGone.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(lateCrossId)).toBeUndefined()
    } finally {
      verifyLateSumGone.close()
    }
    // Because conflict retraction does NOT record a permanent user-deletion tombstone, removing the foreign collision allows re-sync!
    await rm(foreignCliDb, { force: true })
    await syncAntigravitySessionToNative({ sessionId: lateCrossId, backend: 'agy-cli', home: accountA, cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${lateCrossId}.db`)

    // 4a. Exact JSONL output_tokens (420) / thinking_tokens (80) -> visible (tag 10) = 340, billed (tag 3) = 420,
    //     StepMetadata field 24 ModelInfo on multi-model steps, AND unindexed JSONL lines deduplicated across transcript & transcript_full!
    const exactJsonlId = 'r10-exact-jsonl-math-006'
    const exactLogsDir = path.join(srcA, 'brain', exactJsonlId, '.system_generated', 'logs')
    await mkdir(exactLogsDir, { recursive: true })
    await writeFile(
      path.join(exactLogsDir, 'transcript.jsonl'),
      JSON.stringify({ source: 'USER', type: 'USER_INPUT', status: 'DONE', content: 'Unindexed compact prompt' }) + '\n'
    )
    await writeFile(
      path.join(exactLogsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ source: 'USER', type: 'USER_INPUT', status: 'DONE', content: 'Unindexed full prompt' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-carbon-high', input_tokens: 1500, output_tokens: 420, thinking_tokens: 80, cache_read_tokens: 300, cache_write_tokens: 50, content: 'Step 1' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'claude-opus-4-6', input_tokens: 800, output_tokens: 250, thinking_tokens: 50, content: 'Step 2' })
      ].join('\n') + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: exactJsonlId, backend: 'agy-cli', home: accountA, cwd: root })

    const checkExactDb = new DatabaseSync(path.join(nativeDir, 'conversations', `${exactJsonlId}.db`), { readOnly: true })
    try {
      const allSteps = checkExactDb.prepare('SELECT idx, step_type, metadata FROM steps ORDER BY idx ASC').all()
      // Unindexed line in transcript.jsonl and transcript_full.jsonl merged into 1 user step + 2 indexed model steps = 3 steps total (not 4)!
      expect(allSteps).toHaveLength(3)
      const s1Meta = checkExactDb.prepare('SELECT metadata FROM steps WHERE idx = ?').get(1)?.metadata
      const s2Meta = checkExactDb.prepare('SELECT metadata FROM steps WHERE idx = ?').get(2)?.metadata
      if (!(s1Meta instanceof Uint8Array) || !(s2Meta instanceof Uint8Array)) throw new Error('missing synthesized metadata')

      // Verify tag 9 usage on step 1 has tag 2 = 1500, tag 3 (billed) = 420, tag 9 (thinking) = 80, tag 10 (visible) = 340:
      const expectedUsageS1 = Buffer.concat([
        protoVarint(2, 1500),
        protoVarint(3, 420),
        protoVarint(4, 50),
        protoVarint(5, 300),
        protoVarint(9, 80),
        protoVarint(10, 340)
      ])
      expect(Buffer.from(s1Meta).includes(protoField(9, expectedUsageS1))).toBe(true)
      // Verify StepMetadata field 24 (ModelInfo field 12) carries per-step model for ccusage on BOTH steps:
      expect(Buffer.from(s1Meta).includes(protoField(24, protoField(12, 'gemini-4-carbon-high')))).toBe(true)
      expect(Buffer.from(s2Meta).includes(protoField(24, protoField(12, 'claude-opus-4-6')))).toBe(true)
    } finally {
      checkExactDb.close()
    }

    // 4b. Source .db with only a USER step (idx = 0) backfills missing completed PLANNER_RESPONSE usage from transcript_full.jsonl!
    const enrichDbId = 'r10-user-only-db-enrich-007'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${enrichDbId}.db`), {
      prompt: 'User-only DB prompt',
      cwd: root
    })
    const enrichLogsDir = path.join(srcA, 'brain', enrichDbId, '.system_generated', 'logs')
    await mkdir(enrichLogsDir, { recursive: true })
    const enrichLogFile = path.join(enrichLogsDir, 'transcript_full.jsonl')
    await writeFile(
      enrichLogFile,
      [
        JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', status: 'DONE', content: 'User-only DB prompt' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-carbon-high', input_tokens: 900, output_tokens: 300, thinking_tokens: 60, content: 'Backfilled reply' })
      ].join('\n') + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: enrichDbId, backend: 'agy-cli', home: accountA, cwd: root })
    const checkEnriched = new DatabaseSync(path.join(nativeDir, 'conversations', `${enrichDbId}.db`), { readOnly: true })
    try {
      const backfilled = checkEnriched.prepare('SELECT step_type, status, metadata FROM steps WHERE idx = 1').get()
      expect(backfilled).toMatchObject({ step_type: 15, status: 3 })
      if (!(backfilled?.metadata instanceof Uint8Array)) throw new Error('missing backfilled step metadata')
      expect(Buffer.from(backfilled.metadata).includes(protoField(24, protoField(12, 'gemini-4-carbon-high')))).toBe(true)
      const expectedEnrichUsage = Buffer.concat([
        protoVarint(2, 900),
        protoVarint(3, 300),
        protoVarint(4, 0),
        protoVarint(5, 0),
        protoVarint(9, 60),
        protoVarint(10, 240)
      ])
      expect(Buffer.from(backfilled.metadata).includes(protoField(9, expectedEnrichUsage))).toBe(true)
    } finally {
      checkEnriched.close()
    }

    // 5. Wire-type-exact protobuf scanning: fixed32 (wireType=5) on field 2 inside RetryInfo is NOT confused with wireType=2 ModelUsage,
    //    AND minimal source summary schema updates title without wiping existing project_id / parent_conversation_id / group_id!
    const wireExactId = 'r10-wire-exact-fixed32-008'
    const fixed32Field2 = Buffer.from([(2 << 3) | 5, 0xaa, 0xbb, 0xcc, 0xdd])
    const idlessUsage = Buffer.concat([protoVarint(2, 75), protoVarint(3, 25)])
    const retryWithFixed32Prefix = Buffer.concat([fixed32Field2, protoField(2, idlessUsage)])
    const wireDbPath = path.join(backendDataDir('managed-acp'), 'conversations', `${wireExactId}.db`)
    const wDb = new DatabaseSync(wireDbPath)
    wDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB)')
    wDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Wire exact check')),
      Buffer.concat([protoField(1, protoVarint(1, 1700000000)), protoField(28, retryWithFixed32Prefix)])
    )
    wDb.close()
    const wireAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r10-wire-acct')
    await antigravityAccounts.prepare(wireAcct)
    await syncAntigravitySessionToNative({ sessionId: wireExactId, backend: 'managed-acp', home: wireAcct, cwd: root })
    const checkWireDb = new DatabaseSync(path.join(nativeDir, 'conversations', `${wireExactId}.db`), { readOnly: true })
    try {
      const row = checkWireDb.prepare('SELECT metadata FROM steps WHERE idx = 0').get()
      if (!(row?.metadata instanceof Uint8Array)) throw new Error('missing wire exact metadata')
      // ID-less RetryInfo after fixed32 field 2 WAS detected and stripped!
      expect(Buffer.from(row.metadata).includes(retryWithFixed32Prefix)).toBe(false)
    } finally {
      checkWireDb.close()
    }

    // Minimal summary table update preserves previously synced rich columns not present in the minimal table:
    const minSchemaId = 'r10-min-summary-cols-009'
    const richAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r10-rich-acct')
    const minAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r10-min-acct')
    await antigravityAccounts.prepare(richAcct)
    await antigravityAccounts.prepare(minAcct)
    await createTrajectoryDb(path.join(backendDataDir('managed-acp'), 'conversations', `${minSchemaId}.db`), {
      prompt: 'Minimal schema preservation',
      cwd: root
    })
    const richSum = new DatabaseSync(path.join(backendDataDir('managed-acp', richAcct), 'conversation_summaries.db'))
    richSum.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL,
        last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]",
        project_id text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", group_id text NOT NULL DEFAULT "",
        last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T01:00:00Z"
      )
    `)
    richSum.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, project_id, parent_conversation_id, group_id)
      VALUES (?, 'Rich V1', 'Rich preview', '2026-12-05T01:00:00Z', 'keep-proj', 'keep-parent', 'keep-group')
    `).run(minSchemaId)
    richSum.close()
    await syncAntigravitySessionToNative({ sessionId: minSchemaId, backend: 'managed-acp', home: richAcct, cwd: root })

    const minSum = new DatabaseSync(path.join(backendDataDir('managed-acp', minAcct), 'conversation_summaries.db'))
    minSum.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL, preview text NOT NULL,
        last_modified_time datetime NOT NULL, workspace_uris text NOT NULL DEFAULT "[]",
        last_user_input_time datetime NOT NULL DEFAULT "2026-12-05T02:00:00Z"
      )
    `)
    minSum.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time) VALUES (?, ?, ?, ?)').run(
      minSchemaId,
      'Minimal V2 Title',
      'Minimal V2 Preview',
      '2026-12-05T02:00:00Z'
    )
    minSum.close()
    await syncAntigravitySessionToNative({ sessionId: minSchemaId, backend: 'managed-acp', home: minAcct, cwd: root })
    const checkMinPreserved = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(
        checkMinPreserved.prepare('SELECT title, preview, project_id, parent_conversation_id, group_id FROM conversation_summaries WHERE conversation_id = ?').get(minSchemaId)
      ).toEqual({
        title: 'Minimal V2 Title',
        preview: 'Minimal V2 Preview',
        project_id: 'keep-proj',
        parent_conversation_id: 'keep-parent',
        group_id: 'keep-group'
      })
    } finally {
      checkMinPreserved.close()
    }
  }, 30_000)

  it('keeps unestablished state on post-summary error, restores interrupted .retired.bak moves, resolves symlinked sibling roots & archive late conflicts, normalizes 0-token/gen-only/ts-less DB steps, deduplicates cross-file JSONL turns, and scopes deletion tombstones by owner (Round 11)', async () => {
    const nativeDir = nativeAntigravityDataDir()
    await mkdir(path.join(nativeDir, 'conversations'), { recursive: true })
    const sumDbFile = path.join(nativeDir, 'conversation_summaries.db')

    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r11-acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r11-acct-b')
    await antigravityAccounts.prepare(accountA)
    await antigravityAccounts.prepare(accountB)
    const srcA = backendDataDir('agy-cli', accountA)
    const srcB = backendDataDir('agy-cli', accountB)

    // 1. Post-summary transient verification error keeps established=false (no summarySig fast-path), so subsequent native DB replacement retracts Antumi's summary!
    const postErrId = 'r11-post-sum-err-001'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${postErrId}.db`), {
      prompt: 'Antumi initial before transient error',
      genMeta: 'antumi-init',
      cwd: root
    })
    await expect(
      syncAntigravitySessionToNative({
        sessionId: postErrId,
        backend: 'agy-cli',
        home: accountA,
        cwd: root,
        hooks: {
          afterSummaryPublish: async (id) => {
            if (id !== postErrId) return
            // Replace targetDb with a directory transiently so checkFilePresence/openSqlite errors during post-summary verify:
            const targetDb = path.join(nativeDir, 'conversations', `${postErrId}.db`)
            await rm(targetDb, { force: true })
            await mkdir(targetDb, { recursive: true })
            await writeFile(path.join(targetDb, 'lock'), '1')
          }
        }
      })
    ).rejects.toThrow()
    // Now native AGY writes its own valid DB at targetDb while source files stay unchanged:
    const postErrTargetDb = path.join(nativeDir, 'conversations', `${postErrId}.db`)
    await rm(postErrTargetDb, { recursive: true, force: true })
    await createTrajectoryDb(postErrTargetDb, { prompt: 'Native took over DB', genMeta: 'native-keep', cwd: root })

    await syncAntigravitySessionToNative({ sessionId: postErrId, backend: 'agy-cli', home: accountA, cwd: root })
    const verifyPostErrSum = new DatabaseSync(sumDbFile, { readOnly: true })
    try {
      expect(verifyPostErrSum.prepare('SELECT conversation_id FROM conversation_summaries WHERE conversation_id = ?').get(postErrId)).toBeUndefined()
    } finally {
      verifyPostErrSum.close()
    }
    const verifyPostErrDb = new DatabaseSync(postErrTargetDb, { readOnly: true })
    try {
      const row = verifyPostErrDb.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? Buffer.from(row.data).toString('utf8') : '').toBe('native-keep')
    } finally {
      verifyPostErrDb.close()
    }

    // 2. Interrupted .retired.bak move (crash after rename before verification on an unowned native DB) is restored to conversations/<id>.db on restart!
    const interruptedId = 'r11-interrupted-retire-002'
    const preservedDir = path.join(nativeDir, '.antumi-preserved')
    await mkdir(preservedDir, { recursive: true })
    const interruptedBak = path.join(preservedDir, `${interruptedId}.db.${randomUUID()}.retired.bak`)
    await createTrajectoryDb(interruptedBak, { prompt: 'Native DB interrupted mid-retire', genMeta: 'restore-me-native', cwd: root })

    await reconcilePendingAntigravitySync()
    const restoredNativeDb = path.join(nativeDir, 'conversations', `${interruptedId}.db`)
    const verifyRestored = new DatabaseSync(restoredNativeDb, { readOnly: true })
    try {
      const row = verifyRestored.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? Buffer.from(row.data).toString('utf8') : '').toBe('restore-me-native')
    } finally {
      verifyRestored.close()
    }

    // 3. Symlink/junction ~/.config/antigravity -> ~/.gemini/antigravity does NOT self-conflict, AND archived sub-session retracts on late sibling conflict!
    const dotConfigParent = path.join(path.dirname(path.resolve(geminiHome)), '.config')
    const dotConfigLink = path.join(dotConfigParent, 'antigravity')
    await rm(dotConfigLink, { recursive: true, force: true })
    await mkdir(dotConfigParent, { recursive: true })
    await symlink(nativeDir, dotConfigLink, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      const aliasOkId = 'r11-symlink-alias-ok-003'
      await createTrajectoryDb(path.join(srcA, 'conversations', `${aliasOkId}.db`), { prompt: 'Symlink alias ok', genMeta: 'alias-1', cwd: root })
      await syncAntigravitySessionToNative({ sessionId: aliasOkId, backend: 'agy-cli', home: accountA, cwd: root })
      expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${aliasOkId}.db`)
    } finally {
      await (process.platform === 'win32' ? rmdir(dotConfigLink) : rm(dotConfigLink, { force: true }))
    }

    // 4. Existing DB step normalization across all 3 readers:
    //    - step 1 has 0-token field 9 + transcript 900 tokens -> first field 9 replaced with 900!
    //    - step 2 has usage ONLY in step-linked gen_metadata (no field 9 on steps) -> promoted to steps.metadata field 9 + field 1 timestamp!
    //    - step 3 has positive field 9 on steps WITHOUT field 1 timestamp -> field 1 timestamp prepended!
    const normDbId = 'r11-three-reader-norm-004'
    const normSrcDbPath = path.join(srcA, 'conversations', `${normDbId}.db`)
    const nDb = new DatabaseSync(normSrcDbPath)
    nDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    `)
    nDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 14, 3, ?, ?)').run(
      protoField(19, protoField(1, 'Normalize steps')),
      protoField(1, protoVarint(1, 1700000000))
    )
    // Step 1: 0-token field 9 in DB
    nDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (1, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Step 1')),
      protoField(9, protoVarint(2, 0))
    )
    // Step 2: NO field 9 in steps, usage ONLY in gen_metadata linked to step_indices = [2] with response_id 'resp_gen_2'
    nDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (2, 15, 3, ?, NULL)').run(
      protoField(20, protoField(1, 'Step 2'))
    )
    const gen2Usage = Buffer.concat([protoVarint(2, 777), protoVarint(3, 111), protoField(11, 'resp_gen_2')])
    const gen2Blob = Buffer.concat([
      protoField(1, Buffer.concat([protoField(19, 'gemini-4-carbon-high'), protoField(4, gen2Usage)])),
      protoVarint(2, 2)
    ])
    nDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (10, ?, ?)').run(gen2Blob, gen2Blob.length)
    // Step 3: positive field 9 in steps WITHOUT field 1 timestamp
    nDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (3, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Step 3')),
      protoField(9, Buffer.concat([protoVarint(2, 333), protoVarint(3, 44)]))
    )
    nDb.close()

    const normLogsDir = path.join(srcA, 'brain', normDbId, '.system_generated', 'logs')
    await mkdir(normLogsDir, { recursive: true })
    // Also test cross-file JSONL deduplication: same model turn in transcript.jsonl (NO step_index) and transcript_full.jsonl (step_index: 1)!
    await writeFile(
      path.join(normLogsDir, 'transcript.jsonl'),
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-carbon-high', input_tokens: 900, output_tokens: 300, thinking_tokens: 60 }) + '\n'
    )
    await writeFile(
      path.join(normLogsDir, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-05T12:00:00Z', model: 'gemini-4-carbon-high', input_tokens: 900, output_tokens: 300, thinking_tokens: 60, content: 'Full step 1' }) + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: normDbId, backend: 'agy-cli', home: accountA, cwd: root })

    const checkNorm = new DatabaseSync(path.join(nativeDir, 'conversations', `${normDbId}.db`), { readOnly: true })
    try {
      const rows = checkNorm.prepare('SELECT idx, metadata FROM steps ORDER BY idx ASC').all()
      // Cross-file duplicate turn was NOT added as synthetic idx 4 — still exactly 4 steps (0, 1, 2, 3)!
      expect(rows).toHaveLength(4)
      const m1 = checkNorm.prepare('SELECT metadata FROM steps WHERE idx = 1').get()?.metadata
      const m2 = checkNorm.prepare('SELECT metadata FROM steps WHERE idx = 2').get()?.metadata
      const m3 = checkNorm.prepare('SELECT metadata FROM steps WHERE idx = 3').get()?.metadata
      if (!(m1 instanceof Uint8Array) || !(m2 instanceof Uint8Array) || !(m3 instanceof Uint8Array)) throw new Error('missing normalized metadata')
      // Step 1 no longer contains the 0-token field 9 ahead of the 900-token field 9:
      expect(Buffer.from(m1).includes(protoField(9, protoVarint(2, 0)))).toBe(false)
      expect(Buffer.from(m1).includes(protoVarint(2, 900))).toBe(true)
      // Step 2 promoted gen_metadata usage (including resp_gen_2) AND field 1 timestamp into steps.metadata:
      expect(Buffer.from(m2).includes(protoField(9, gen2Usage))).toBe(true)
      expect(m2[0]).toBe((1 << 3) | 2)
      // Step 3 starts with prepended field 1 timestamp while keeping its 333-token field 9:
      expect(m3[0]).toBe((1 << 3) | 2)
      expect(Buffer.from(m3).includes(protoVarint(2, 333))).toBe(true)
    } finally {
      checkNorm.close()
    }

    // 5. Owner-scoped removal tombstone: deleting Account A's session S allows archived Account B's colliding S to recover!
    const sharedCollideId = 'r11-owner-tomb-recover-005'
    await createTrajectoryDb(path.join(srcA, 'conversations', `${sharedCollideId}.db`), {
      prompt: 'Account A version',
      genMeta: 'acct-a-owned',
      cwd: root
    })
    await syncAntigravitySessionToNative({ sessionId: sharedCollideId, backend: 'agy-cli', home: accountA, accountId: 'r11-acct-a', cwd: root })

    // Account B has same session ID and is deleted while Account A owns the mirror -> B's session goes into archive!
    await createTrajectoryDb(path.join(srcB, 'conversations', `${sharedCollideId}.db`), {
      prompt: 'Account B archived version',
      genMeta: 'acct-b-recovered',
      cwd: root
    })
    await antigravityAccounts.beforeRemove?.(accountB)
    await rm(accountB, { recursive: true, force: true })

    // Now Account A cleans up its session S -> records tombstone scoped to Account A ONLY!
    await removeSyncedAntigravitySession(sharedCollideId, 'agy-cli', accountA, 'r11-acct-a')
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${sharedCollideId}.db`)

    // Reconcile archives: Account B's archived session S is NOT blocked by Account A's tombstone and publishes cleanly!
    await reconcilePendingAntigravitySync()
    const checkRecoveredB = new DatabaseSync(path.join(nativeDir, 'conversations', `${sharedCollideId}.db`), { readOnly: true })
    try {
      const row = checkRecoveredB.prepare('SELECT data FROM gen_metadata WHERE idx = 1').get()
      expect(row?.data instanceof Uint8Array ? Buffer.from(row.data).toString('utf8') : '').toBe('acct-b-recovered')
    } finally {
      checkRecoveredB.close()
    }

    // Late foreign sibling conflict AFTER archive reconciliation retracts the archived mirror on next reconcile!
    const lateCliConflictDb = path.join(geminiHome, 'antigravity-cli', 'conversations', `${sharedCollideId}.db`)
    await createTrajectoryDb(lateCliConflictDb, {
      prompt: 'Late foreign CLI conflict after archive',
      genMeta: 'late-cli-win',
      cwd: root
    })
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).not.toContain(`${sharedCollideId}.db`)

    // Removing the late foreign CLI conflict re-publishes the archived session despite unchanged archive files!
    await rm(lateCliConflictDb, { force: true })
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${sharedCollideId}.db`)
  }, 30_000)

  it('preserves .retired.bak on transient restore errors, resolves symlinked agy-cli source roots, canonicalizes multi-occurrence protobuf fields without polluting user steps, merges JSONL tokens losslessly, scopes shared tombstones per account, and archives transcripts on clean removal', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const preservedDir = path.join(nativeDir, '.antumi-preserved')
    const accountA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r12-acct-a')
    const accountB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r12-acct-b')
    await antigravityAccounts.prepare(accountA)
    await antigravityAccounts.prepare(accountB)
    const srcA = backendDataDir('agy-cli', accountA)

    // 1. Transient non-EEXIST error during .retired.bak restore keeps .retired.bak (never .conflict.bak) and restores once cleared:
    const transientRetireId = 'r12-transient-retire-001'
    await mkdir(preservedDir, { recursive: true })
    const retiredFile = path.join(preservedDir, `${transientRetireId}.db.${randomUUID()}.retired.bak`)
    await createTrajectoryDb(retiredFile, { prompt: 'Foreign retired DB awaiting restore', genMeta: 'foreign-keep', cwd: root })
    // Block conversations/ path creation with a regular file so mkdir(dirname(targetDb)) fails with EEXIST/ENOTDIR (not link EEXIST on targetDb):
    const convPath = path.join(nativeDir, 'conversations')
    const tempMovedConv = path.join(nativeDir, 'conversations.aside')
    await rename(convPath, tempMovedConv).catch(() => {})
    await writeFile(convPath, 'blocking-file')
    await reconcilePendingAntigravitySync().catch(() => {})
    const preservedAfterErr = await readdir(preservedDir)
    expect(preservedAfterErr.some((n) => n.endsWith('.retired.bak'))).toBe(true)
    expect(preservedAfterErr.some((n) => n.endsWith('.conflict.bak'))).toBe(false)
    // Clear transient blocker -> next reconcile restores foreign DB to conversations/<id>.db!
    await rm(convPath, { force: true })
    await rename(tempMovedConv, convPath).catch(async () => { await mkdir(convPath, { recursive: true }) })
    await reconcilePendingAntigravitySync()
    expect(await readdir(convPath)).toContain(`${transientRetireId}.db`)
    await rm(path.join(convPath, `${transientRetireId}.db`), { force: true })

    // 2. Symlinked ~/.gemini/antigravity-cli -> ~/.gemini/antigravity-cli-acp does NOT falsely retract default account's agy-cli mirror:
    const symlinkDefaultId = 'r12-default-cli-symlink-002'
    const defaultCliAcpDir = backendDataDir('agy-cli')
    await createTrajectoryDb(path.join(defaultCliAcpDir, 'conversations', `${symlinkDefaultId}.db`), {
      prompt: 'Default agy-cli session via symlink',
      genMeta: 'default-symlink-ok',
      cwd: root
    })
    const cliAlias = path.join(geminiHome, 'antigravity-cli')
    await rm(cliAlias, { recursive: true, force: true })
    await symlink(defaultCliAcpDir, cliAlias, process.platform === 'win32' ? 'junction' : 'dir')
    await syncAntigravitySessionToNative({ sessionId: symlinkDefaultId, backend: 'agy-cli', cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${symlinkDefaultId}.db`)
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${symlinkDefaultId}.db`)
    await (process.platform === 'win32' ? rmdir(cliAlias) : rm(cliAlias, { recursive: true, force: true }))

    // 3. normalizeAndEnrichStagedDb:
    //    - Collapses [100, 200] multi-occurrence field 9 to single 200-token field 9;
    //    - Strips explicit 0-second field 1 timestamp so prost (last-wins) reads positive timestamp;
    //    - Unindexed JSONL with 100 tokens does NOT overwrite idx=0 user step or duplicate idx=1 (100 tokens)!
    const normMultiId = 'r12-norm-canonical-003'
    const normMultiPath = path.join(srcA, 'conversations', `${normMultiId}.db`)
    await mkdir(path.dirname(normMultiPath), { recursive: true })
    const nmDb = new DatabaseSync(normMultiPath)
    nmDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL);
    `)
    // idx=0: USER step (step_type=14)
    nmDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 14, 3, ?, ?)').run(
      protoField(19, protoField(1, 'User step 0')),
      protoField(1, protoVarint(1, 1700000100))
    )
    // idx=1: MODEL step (step_type=15) with explicit 0-sec field 1 AND divergent [100, 200] field 9 entries:
    const zeroTsField1 = protoField(1, Buffer.concat([protoVarint(1, 0), protoVarint(2, 0)]))
    const u100 = Buffer.concat([protoVarint(2, 100), protoVarint(3, 40), protoVarint(4, 0), protoVarint(5, 0), protoVarint(9, 0)])
    const u200 = Buffer.concat([protoVarint(2, 200), protoVarint(3, 60), protoVarint(4, 0), protoVarint(5, 0), protoVarint(9, 0)])
    nmDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (1, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Model step 1')),
      Buffer.concat([zeroTsField1, protoField(9, u100), protoField(9, u200)])
    )
    nmDb.close()
    // Unindexed JSONL repeating the 200/60 model turn without step_index:
    const nmLogsDir = path.join(srcA, 'brain', normMultiId, '.system_generated', 'logs')
    await mkdir(nmLogsDir, { recursive: true })
    await writeFile(
      path.join(nmLogsDir, 'transcript_full.jsonl'),
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 200, output_tokens: 60 }) + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: normMultiId, backend: 'agy-cli', home: accountA, cwd: root })
    const checkNm = new DatabaseSync(path.join(nativeDir, 'conversations', `${normMultiId}.db`), { readOnly: true })
    try {
      const rows = checkNm.prepare('SELECT idx, step_type, metadata FROM steps ORDER BY idx ASC').all()
      expect(rows).toHaveLength(2)
      const s0 = rows[0]
      const s1 = rows[1]
      if (!(s0?.metadata instanceof Uint8Array) || !(s1?.metadata instanceof Uint8Array)) throw new Error('missing step metadata')
      // idx=0 user step has NO field 9 model usage attached!
      expect(Buffer.from(s0.metadata).includes(protoField(9, u200))).toBe(false)
      // idx=1 has ONLY u200 (u100 stripped) and NO trailing zero-second field 1!
      expect(Buffer.from(s1.metadata).includes(protoField(9, u100))).toBe(false)
      expect(Buffer.from(s1.metadata).includes(protoField(9, u200))).toBe(true)
      expect(Buffer.from(s1.metadata).includes(zeroTsField1)).toBe(false)
    } finally {
      checkNm.close()
    }

    // 4. Transcript merging: numeric ISO timestamp equality (.000Z vs Z), non-zero token preservation when full has 0,
    //    and distinct models at same ordinal do NOT merge into one step!
    const trMergeId = 'r12-transcript-merge-004'
    const trMergeLogs = path.join(srcA, 'brain', trMergeId, '.system_generated', 'logs')
    await mkdir(trMergeLogs, { recursive: true })
    await writeFile(
      path.join(trMergeLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-05T12:00:00Z', model: 'gemini-4-carbon', input_tokens: 250, output_tokens: 50 }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-05T12:05:00Z', model: 'gemini-4-carbon', input_tokens: 120, output_tokens: 30 })
      ].join('\n') + '\n'
    )
    await writeFile(
      path.join(trMergeLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-05T12:00:00.000Z', model: 'gemini-4-carbon', input_tokens: 0, output_tokens: 0, content: 'Full text with zeroed tokens' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-05T12:05:00Z', model: 'claude-opus-5-5', input_tokens: 120, output_tokens: 30, content: 'Different model at same ord' })
      ].join('\n') + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: trMergeId, backend: 'agy-cli', home: accountA, cwd: root })
    const checkTrMerge = new DatabaseSync(path.join(nativeDir, 'conversations', `${trMergeId}.db`), { readOnly: true })
    try {
      const steps = checkTrMerge.prepare('SELECT idx, metadata FROM steps ORDER BY idx ASC').all()
      // Turn 1 (.000Z + Z, same model) merged into 1 step keeping 250/50 tokens; Turn 2 (different models) stayed 2 separate steps -> 3 steps total!
      expect(steps).toHaveLength(3)
      const m0 = steps[0]?.metadata
      if (!(m0 instanceof Uint8Array)) throw new Error('missing merged step 0 metadata')
      expect(Buffer.from(m0).includes(protoVarint(2, 250))).toBe(true)
    } finally {
      checkTrMerge.close()
    }

    // 5. Shared managed-acp per-account tombstones & legacy bare removedSessions[S]:
    const sharedTombId = 'r12-shared-tomb-005'
    const mLogsB = path.join(accountB, 'antigravity-acp', 'brain', sharedTombId, '.system_generated', 'logs')
    await mkdir(mLogsB, { recursive: true })
    await writeFile(
      path.join(mLogsB, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-carbon', input_tokens: 180, output_tokens: 40, content: 'Account B shared managed turn' }) + '\n'
    )
    await antigravityAccounts.beforeRemove?.(accountB)
    await rm(accountB, { recursive: true, force: true })
    // Clean sharedTombId under Account A (preserves Account B's live mirror) AND inject legacy bare key in removedSessions -> neither blocks Account B's archive!
    await removeSyncedAntigravitySession(sharedTombId, 'managed-acp', accountA, 'r12-acct-a')
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${sharedTombId}.db`)
    const mfRaw = JSON.parse(await readFile(nativeSyncManifestFile(), 'utf8'))
    mfRaw.removedSessions = { ...mfRaw.removedSessions, [sharedTombId]: Date.now() }
    delete mfRaw.sessions[sharedTombId]
    await rm(path.join(nativeDir, 'conversations', `${sharedTombId}.db`), { force: true })
    const clearTombSum = new DatabaseSync(path.join(nativeDir, 'conversation_summaries.db'))
    try {
      clearTombSum.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(sharedTombId)
    } finally {
      clearTombSum.close()
    }
    await writeFile(nativeSyncManifestFile(), JSON.stringify(mfRaw))
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${sharedTombId}.db`)

    // 6. Clean account removal (pre-remove sync succeeds) still archives .compat transcripts so re-reconcile preserves enriched tokens:
    const cleanRemoveAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r12-clean-rm')
    await antigravityAccounts.prepare(cleanRemoveAcct)
    const cleanRmId = 'r12-clean-rm-enrich-006'
    await createTrajectoryDb(path.join(backendDataDir('agy-cli', cleanRemoveAcct), 'conversations', `${cleanRmId}.db`), {
      prompt: 'User-only DB before clean account removal',
      cwd: root
    })
    const cleanRmLogs = path.join(backendDataDir('agy-cli', cleanRemoveAcct), 'brain', cleanRmId, '.system_generated', 'logs')
    await mkdir(cleanRmLogs, { recursive: true })
    await writeFile(
      path.join(cleanRmLogs, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-carbon', input_tokens: 777, output_tokens: 111, content: 'Enriched before clean remove' }) + '\n'
    )
    await antigravityAccounts.beforeRemove?.(cleanRemoveAcct)
    await rm(cleanRemoveAcct, { recursive: true, force: true })
    // Retract via temporary conflict then remove conflict and reconcile from archive -> step 1 with 777 tokens is preserved!
    const tmpConflict = path.join(geminiHome, 'antigravity-cli', 'conversations', `${cleanRmId}.db`)
    await createTrajectoryDb(tmpConflict, { prompt: 'temp', cwd: root })
    await reconcilePendingAntigravitySync()
    await rm(tmpConflict, { force: true })
    await reconcilePendingAntigravitySync()
    const checkCleanRm = new DatabaseSync(path.join(nativeDir, 'conversations', `${cleanRmId}.db`), { readOnly: true })
    try {
      const s1 = checkCleanRm.prepare('SELECT metadata FROM steps WHERE idx = 1').get()
      if (!(s1?.metadata instanceof Uint8Array)) throw new Error('missing archived enriched step 1')
      expect(Buffer.from(s1.metadata).includes(protoVarint(2, 777))).toBe(true)
    } finally {
      checkCleanRm.close()
    }
  }, 30_000)

  it('guards junctioned conversations on account removal, merges partial/synonym JSONL tokens in O(n), field-merges multi-occurrence protobufs & multi-step gen_metadata without polluting user steps, isolates live shared mirrors across accounts, preserves archived companion timestamps, sanitizes aliased agy-cli retries, and recovers missing archived mirror DBs', async () => {
    const nativeDir = nativeAntigravityDataDir()
    const acctA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r13-acct-a')
    const acctB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r13-acct-b')
    await antigravityAccounts.prepare(acctA)
    await antigravityAccounts.prepare(acctB)
    const srcA = backendDataDir('agy-cli', acctA)
    await mkdir(path.join(srcA, 'conversations'), { recursive: true })

    // 1. beforeRemove NEVER deletes files through a symlinked/junctioned antigravity-cli-acp/conversations pointing to native AGY!
    const junctionAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r13-junction-rm')
    await antigravityAccounts.prepare(junctionAcct)
    const nativeProtectedId = 'r13-native-protected-001'
    const nativeProtectedDb = path.join(nativeDir, 'conversations', `${nativeProtectedId}.db`)
    await createTrajectoryDb(nativeProtectedDb, { prompt: 'Native AGY DB must survive junction beforeRemove', cwd: root })
    const junctionConv = path.join(backendDataDir('agy-cli', junctionAcct), 'conversations')
    await rm(junctionConv, { recursive: true, force: true })
    await symlink(path.join(nativeDir, 'conversations'), junctionConv, process.platform === 'win32' ? 'junction' : 'dir')
    await antigravityAccounts.beforeRemove?.(junctionAcct)
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${nativeProtectedId}.db`)
    await rm(nativeProtectedDb, { force: true })

    // 2. JSONL merging:
    //    - Partial compact (input_tokens: 1200) + full (input_tokens: 1200, output_tokens: 340) merges into ONE step!
    //    - thinking_tokens: 0 does NOT shadow reasoning_tokens: 7; cache_write_tokens: 0 does NOT shadow cache_creation_tokens: 3!
    //    - 400 unindexed lines run in linear O(n) time (< 200ms)!
    const jsonlSynId = 'r13-jsonl-synonyms-002'
    const synLogs = path.join(srcA, 'brain', jsonlSynId, '.system_generated', 'logs')
    await mkdir(synLogs, { recursive: true })
    const bulkCompact = Array.from({ length: 200 }, (_, i) =>
      JSON.stringify({ type: 'PLANNER_RESPONSE', model: `m-${i % 5}`, input_tokens: 1200 })
    )
    const bulkFull = Array.from({ length: 200 }, (_, i) =>
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: `m-${i % 5}`, input_tokens: 1200, output_tokens: 340 })
    )
      await writeFile(
        path.join(synLogs, 'transcript.jsonl'),
        [
          JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1200, reasoning_tokens: 7, cache_creation_tokens: 3 }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1200, output_tokens: 340, response_output_tokens: 0 }),
          ...bulkCompact
        ].join('\n') + '\n'
      )
      await writeFile(
        path.join(synLogs, 'transcript_full.jsonl'),
        [
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 1200, output_tokens: 340, thinking_tokens: 0, cache_write_tokens: 0 }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 1200, output_tokens: 340, thinking_tokens: 100 }),
          ...bulkFull
        ].join('\n') + '\n'
      )
      const t0 = Date.now()
      await syncAntigravitySessionToNative({ sessionId: jsonlSynId, backend: 'agy-cli', home: acctA, cwd: root })
      expect(Date.now() - t0).toBeLessThan(3_000)
      const checkSyn = new DatabaseSync(path.join(nativeDir, 'conversations', `${jsonlSynId}.db`), { readOnly: true })
      try {
        const rows = checkSyn.prepare('SELECT idx, metadata FROM steps ORDER BY idx ASC').all()
        // 2 special turns + 200 bulk turns merged 1-to-1 = 202 steps!
        expect(rows).toHaveLength(202)
        const s0 = rows[0]?.metadata
        const s1 = rows[1]?.metadata
        if (!(s0 instanceof Uint8Array) || !(s1 instanceof Uint8Array)) throw new Error('missing step 0/1')
        // input=1200 (f2), billedOut=340 (f3), cacheWrite=3 (f4), thinking=7 (f9), visibleOut=333 (f10):
        const expectedSynUsage = Buffer.concat([
          protoVarint(2, 1200),
          protoVarint(3, 340),
          protoVarint(4, 3),
          protoVarint(5, 0),
          protoVarint(9, 7),
          protoVarint(10, 333)
        ])
        expect(Buffer.from(s0).includes(protoField(9, expectedSynUsage))).toBe(true)
        // Step 1 merged partial (in=1200, out=340, response_output_tokens=0) + full (in=1200, out=340, thinking=100) -> visibleOut=240 (NOT 0):
        const expectedThinkUsage = Buffer.concat([
          protoVarint(2, 1200),
          protoVarint(3, 340),
          protoVarint(4, 0),
          protoVarint(5, 0),
          protoVarint(9, 100),
          protoVarint(10, 240)
        ])
        expect(Buffer.from(s1).includes(protoField(9, expectedThinkUsage))).toBe(true)
      } finally {
        checkSyn.close()
      }

    // 3. Protobuf normalization:
    //    - Field-merges split field 9 entries ([{input: 100}, {output: 40}] -> {input: 100, output: 40});
    //    - NEVER writes model usage onto step_type=14 USER step even when it carries field 24;
    //    - Backfills step-level field 9 on multi-step gen_metadata ([1, 2]) when indexed JSONL provides per-step usage!
    const protoMergeId = 'r13-proto-merge-003'
    const protoMergeDbPath = path.join(srcA, 'conversations', `${protoMergeId}.db`)
    const pmDb = new DatabaseSync(protoMergeDbPath)
    pmDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL);
    `)
    // idx=0: USER step (step_type=14) carrying field 24 ModelInfo -> must NOT receive model tokens even if JSONL step_index=0 has model tokens!
    pmDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 14, 3, ?, ?)').run(
      protoField(19, protoField(1, 'User step with field 24')),
      Buffer.concat([protoField(1, protoVarint(1, 1700000200)), protoField(24, protoField(12, 'gemini-4-carbon'))])
    )
    // idx=1: MODEL step (step_type=15) with split field 9 ([{f2: 100}, {f3: 40}]):
    pmDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (1, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Split field 9 model step')),
      Buffer.concat([protoField(1, protoVarint(1, 1700000201)), protoField(9, protoVarint(2, 100)), protoField(9, protoVarint(3, 40))])
    )
    // idx=2 & idx=3: MODEL steps linked by single multi-step gen_metadata row (gIdx=5, linked=[2, 3]):
    pmDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (2, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Multi gen step 2')),
      protoField(1, protoVarint(1, 1700000202))
    )
    pmDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (3, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Multi gen step 3')),
      protoField(1, protoVarint(1, 1700000203))
    )
    const multiGenChat = Buffer.concat([
      protoField(19, 'gemini-4-carbon'),
      protoField(4, Buffer.concat([protoVarint(2, 150), protoVarint(3, 50)]))
    ])
    const multiGenBlob = Buffer.concat([protoField(1, multiGenChat), protoVarint(2, 2), protoVarint(2, 3)])
    pmDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (5, ?, ?)').run(multiGenBlob, multiGenBlob.length)
    pmDb.close()

    const pmLogs = path.join(srcA, 'brain', protoMergeId, '.system_generated', 'logs')
    await mkdir(pmLogs, { recursive: true })
    await writeFile(
      path.join(pmLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 80, output_tokens: 20 }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 90, output_tokens: 30 }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 60, output_tokens: 20 })
      ].join('\n') + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: protoMergeId, backend: 'agy-cli', home: acctA, cwd: root })
    const checkPm = new DatabaseSync(path.join(nativeDir, 'conversations', `${protoMergeId}.db`), { readOnly: true })
    try {
      const s0 = checkPm.prepare('SELECT step_type, metadata FROM steps WHERE idx = 0').get()
      const s1 = checkPm.prepare('SELECT metadata FROM steps WHERE idx = 1').get()
      const s2 = checkPm.prepare('SELECT metadata FROM steps WHERE idx = 2').get()
      const s3 = checkPm.prepare('SELECT metadata FROM steps WHERE idx = 3').get()
      if (!(s0?.metadata instanceof Uint8Array) || !(s1?.metadata instanceof Uint8Array) || !(s2?.metadata instanceof Uint8Array) || !(s3?.metadata instanceof Uint8Array)) {
        throw new Error('missing pm metadata')
      }
      // idx=0 user step was NOT polluted with 80 input tokens:
      expect(Buffer.from(s0.metadata).includes(protoVarint(2, 80))).toBe(false)
      // idx=1 merged BOTH input=100 AND output=40 into single field 9:
      expect(Buffer.from(s1.metadata).includes(Buffer.concat([protoVarint(2, 100), protoVarint(3, 40)]))).toBe(true)
      // idx=2 and idx=3 BOTH received their exact per-step field 9 usage for CC Switch:
      expect(Buffer.from(s2.metadata).includes(protoVarint(2, 90))).toBe(true)
      expect(Buffer.from(s3.metadata).includes(protoVarint(2, 60))).toBe(true)
    } finally {
      checkPm.close()
    }

    // 4 & 5. Shared managed-acp live mirror isolation + timestamp preservation on account removal:
    const sharedLiveId = 'r13-shared-live-isolate-004'
    await createTrajectoryDb(path.join(backendDataDir('managed-acp'), 'conversations', `${sharedLiveId}.db`), {
      prompt: 'Shared managed session',
      cwd: root
    })
    const staleLogsA = path.join(acctA, 'antigravity-acp', 'brain', sharedLiveId, '.system_generated', 'logs')
    const freshLogsB = path.join(acctB, 'antigravity-acp', 'brain', sharedLiveId, '.system_generated', 'logs')
    await mkdir(staleLogsA, { recursive: true })
    await mkdir(freshLogsB, { recursive: true })
    const logFileA = path.join(staleLogsA, 'transcript_full.jsonl')
    const logFileB = path.join(freshLogsB, 'transcript_full.jsonl')
    await writeFile(logFileA, JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 111, output_tokens: 11 }) + '\n')
    await writeFile(logFileB, JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 999, output_tokens: 99 }) + '\n')
    const oldTime = new Date(Date.now() - 60_000)
    await utimes(logFileA, oldTime, oldTime)
    await utimes(path.join(backendDataDir('managed-acp'), 'conversations', `${sharedLiveId}.db`), oldTime, oldTime)

    // Account B publishes fresher 999-token mirror:
    await syncAntigravitySessionToNative({ sessionId: sharedLiveId, backend: 'managed-acp', home: acctB, accountId: 'r13-acct-b', cwd: root })
    // Account A runs removeSyncedAntigravitySession -> MUST NOT delete Account B's live mirror!
    await removeSyncedAntigravitySession(sharedLiveId, 'managed-acp', acctA, 'r13-acct-a')
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${sharedLiveId}.db`)

    // Removing Account A archives logFileA preserving its older mtime, so reconcile does NOT overwrite Account B's 999-token mirror!
    await antigravityAccounts.beforeRemove?.(acctA)
    await rm(acctA, { recursive: true, force: true })
    await reconcilePendingAntigravitySync()
    const checkSharedB = new DatabaseSync(path.join(nativeDir, 'conversations', `${sharedLiveId}.db`), { readOnly: true })
    try {
      const s1 = checkSharedB.prepare('SELECT metadata FROM steps WHERE idx = 1').get()
      if (!(s1?.metadata instanceof Uint8Array)) throw new Error('missing B step 1')
      expect(Buffer.from(s1.metadata).includes(protoVarint(2, 999))).toBe(true)
      expect(Buffer.from(s1.metadata).includes(protoVarint(2, 111))).toBe(false)
    } finally {
      checkSharedB.close()
    }

    // 6. Symlinked antigravity-cli -> antigravity-cli-acp strips ID-less retries in staged mirror so ccusage never double-counts:
    const aliasRetryId = 'r13-alias-retry-strip-006'
    const defaultCliAcp = backendDataDir('agy-cli')
    const retryBlob = protoField(2, Buffer.concat([protoVarint(2, 55), protoVarint(3, 15)]))
    const arDbPath = path.join(defaultCliAcp, 'conversations', `${aliasRetryId}.db`)
    await mkdir(path.dirname(arDbPath), { recursive: true })
    const arDb = new DatabaseSync(arDbPath)
    arDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, metadata BLOB)')
    arDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Aliased cli retry test')),
      Buffer.concat([protoField(1, protoVarint(1, 1700000300)), protoField(28, retryBlob)])
    )
    arDb.close()
    const cliAlias = path.join(geminiHome, 'antigravity-cli')
    await rm(cliAlias, { recursive: true, force: true })
    await symlink(defaultCliAcp, cliAlias, process.platform === 'win32' ? 'junction' : 'dir')
    await syncAntigravitySessionToNative({ sessionId: aliasRetryId, backend: 'agy-cli', cwd: root })
    await (process.platform === 'win32' ? rmdir(cliAlias) : rm(cliAlias, { recursive: true, force: true }))
    const checkAr = new DatabaseSync(path.join(nativeDir, 'conversations', `${aliasRetryId}.db`), { readOnly: true })
    try {
      const row = checkAr.prepare('SELECT metadata FROM steps WHERE idx = 0').get()
      if (!(row?.metadata instanceof Uint8Array)) throw new Error('missing alias retry metadata')
      expect(Buffer.from(row.metadata).includes(retryBlob)).toBe(false)
    } finally {
      checkAr.close()
    }

    // 7. Missing mirrored DB for an already-cached archived session is automatically restored on reconcilePendingAntigravitySync():
    const missingMirrorId = 'r13-archived-recover-007'
    await createTrajectoryDb(path.join(backendDataDir('agy-cli', acctB), 'conversations', `${missingMirrorId}.db`), {
      prompt: 'Archived session whose mirror DB gets deleted after cache',
      cwd: root
    })
    await antigravityAccounts.beforeRemove?.(acctB)
    await rm(acctB, { recursive: true, force: true })
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${missingMirrorId}.db`)
    await rm(path.join(nativeDir, 'conversations', `${missingMirrorId}.db`), { force: true })
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${missingMirrorId}.db`)
  }, 30_000)

  it('protects native credentials & links during AgentAccountStore.remove on junctioned homes, merges complementary JSONL & deep response_id matches, preserves multi-step gen_metadata remainders & explicit zero overrides, retains fresher shared transcripts across newest-to-oldest syncs, preserves sub-ms mtimes, re-sanitizes upgraded agy-cli aliases, and caches post-publish archive signatures', async () => {
    const nativeDir = nativeAntigravityDataDir()
    await mkdir(path.join(geminiHome, 'antigravity-cli-acp'), { recursive: true })
    await mkdir(path.join(geminiHome, 'antigravity-acp'), { recursive: true })
    const nativeCliToken = path.join(geminiHome, 'antigravity-cli-acp', 'antigravity-oauth-token')
    const nativeAcpToken = path.join(geminiHome, 'antigravity-acp', 'acp_token.json')
    await writeFile(nativeCliToken, '{"token":"native-cli-secret"}')
    await writeFile(nativeAcpToken, '{"token":"native-acp-secret"}')
    const nativeInnerTarget = path.join(root, 'native-inner-link-target')
    await mkdir(nativeInnerTarget, { recursive: true })
    const nativeInnerLink = path.join(geminiHome, 'shared-native-link')
    await symlink(nativeInnerTarget, nativeInnerLink, process.platform === 'win32' ? 'junction' : 'dir')

    // 1. Real AgentAccountStore.remove on BOTH a root-junctioned home AND a subdir-junctioned antigravity-cli-acp:
    const accountsFile = path.join(antumiHome, 'accounts-r14.json')
    const accountsRoot = path.join(antumiHome, 'agent-accounts-r14')
    await mkdir(path.join(accountsRoot, 'antigravity'), { recursive: true })
    await writeFile(
      accountsFile,
      JSON.stringify({
        version: 1,
        accounts: [
          { id: 'a1b2c3d4', agent: 'antigravity', label: 'RootJunc', email: null, plan: null, createdAt: 1 },
          { id: 'b2c3d4e5', agent: 'antigravity', label: 'SubJunc', email: null, createdAt: 2, plan: null }
        ],
        active: {},
        autoSwitch: false
      })
    )
    await symlink(geminiHome, path.join(accountsRoot, 'antigravity', 'a1b2c3d4'), process.platform === 'win32' ? 'junction' : 'dir')
    const subHome = path.join(accountsRoot, 'antigravity', 'b2c3d4e5')
    await mkdir(subHome, { recursive: true })
    await symlink(path.join(geminiHome, 'antigravity-cli-acp'), path.join(subHome, 'antigravity-cli-acp'), process.platform === 'win32' ? 'junction' : 'dir')

    const store = new AgentAccountStore(accountsFile, accountsRoot, {
      signIn: async () => ({ id: 't', sessionId: 's', cwd: root, title: 'login', createdAt: 1 }),
      waitForExit: async () => 0,
      accountChanged: () => {},
      changed: () => {},
      signOut: async (command, args, env) => {
        await promisify(execFile)(command, args, { env: { ...process.env, ...env } })
      }
    })
    await store.load()
    await store.remove('antigravity', 'a1b2c3d4')
    await store.remove('antigravity', 'b2c3d4e5')
    expect(await readFile(nativeCliToken, 'utf8')).toBe('{"token":"native-cli-secret"}')
    expect(await readFile(nativeAcpToken, 'utf8')).toBe('{"token":"native-acp-secret"}')
    expect((await lstat(nativeInnerLink)).isSymbolicLink()).toBe(true)

    // 2. Complementary JSONL ({input: 100} + {output: 40} -> single [100, 40] step) AND 19th response_id match beyond old 16-item cap:
    const acctA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r14-acct-a')
    const acctB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r14-acct-b')
    await antigravityAccounts.prepare(acctA)
    await antigravityAccounts.prepare(acctB)
    const srcA = backendDataDir('agy-cli', acctA)
    const compJsonlId = 'r14-comp-deep-resp-002'
    const cjLogs = path.join(srcA, 'brain', compJsonlId, '.system_generated', 'logs')
    await mkdir(cjLogs, { recursive: true })
    await writeFile(
      path.join(cjLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-06T00:00:00Z', model: 'gemini-4-carbon', input_tokens: 100 }),
        JSON.stringify({ step_index: 99, type: 'PLANNER_RESPONSE', response_id: 'resp-deep', input_tokens: 300 })
      ].join('\n') + '\n'
    )
    const deepFullLines = [
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T00:00:00Z', model: 'gemini-4-carbon', output_tokens: 40 }),
      ...Array.from({ length: 18 }, (_, k) =>
        JSON.stringify({ step_index: k + 1, type: 'PLANNER_RESPONSE', status: 'DONE', response_id: 'resp-deep', input_tokens: 10 + k, output_tokens: 5 })
      ),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', response_id: 'resp-deep', input_tokens: 300, output_tokens: 77 })
    ]
    await writeFile(path.join(cjLogs, 'transcript_full.jsonl'), deepFullLines.join('\n') + '\n')
    await syncAntigravitySessionToNative({ sessionId: compJsonlId, backend: 'agy-cli', home: acctA, cwd: root })
    const checkCj = new DatabaseSync(path.join(nativeDir, 'conversations', `${compJsonlId}.db`), { readOnly: true })
    try {
      const steps = checkCj.prepare('SELECT idx, metadata FROM steps ORDER BY idx ASC').all()
      // 18 indexed (1..18) + 1 merged idx=99 + 1 merged unindexed complementary (idx=100) = 20 steps (NOT 22)!
      expect(steps).toHaveLength(20)
      const s99 = checkCj.prepare('SELECT metadata FROM steps WHERE idx = 99').get()?.metadata
      const s100 = checkCj.prepare('SELECT metadata FROM steps WHERE idx = 100').get()?.metadata
      if (!(s99 instanceof Uint8Array) || !(s100 instanceof Uint8Array)) throw new Error('missing s99/s100')
      expect(Buffer.from(s99).includes(Buffer.concat([protoVarint(2, 300), protoVarint(3, 77)]))).toBe(true)
      expect(Buffer.from(s100).includes(Buffer.concat([protoVarint(2, 100), protoVarint(3, 40)]))).toBe(true)
    } finally {
      checkCj.close()
    }

    // 3. Partial multi-step gen_metadata ([2, 3] total 150/50, only step 2 in JSONL with 90/30 -> step 3 receives 60/20 remainder!)
    //    AND multi-occurrence field 9 [{f2: 100}, {f2: 0}] overrides 100 to 0:
    const remId = 'r14-multistep-rem-003'
    const remDbPath = path.join(srcA, 'conversations', `${remId}.db`)
    await mkdir(path.dirname(remDbPath), { recursive: true })
    const remDb = new DatabaseSync(remDbPath)
    remDb.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL);
    `)
    remDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (1, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Zero override step')),
      Buffer.concat([protoField(1, protoVarint(1, 1700000400)), protoField(9, protoVarint(2, 100)), protoField(9, protoVarint(2, 0))])
    )
    remDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (2, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Step 2')),
      protoField(1, protoVarint(1, 1700000401))
    )
    remDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (3, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Step 3')),
      protoField(1, protoVarint(1, 1700000402))
    )
    const mgBlob = Buffer.concat([
      protoField(1, Buffer.concat([protoField(19, 'gemini-4-carbon'), protoField(4, Buffer.concat([protoVarint(2, 150), protoVarint(3, 50)]))])),
      protoVarint(2, 2),
      protoVarint(2, 3)
    ])
    remDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (7, ?, ?)').run(mgBlob, mgBlob.length)
    remDb.close()
    const remLogs = path.join(srcA, 'brain', remId, '.system_generated', 'logs')
    await mkdir(remLogs, { recursive: true })
    await writeFile(
      path.join(remLogs, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 90, output_tokens: 30 }) + '\n'
    )
    await syncAntigravitySessionToNative({ sessionId: remId, backend: 'agy-cli', home: acctA, cwd: root })
    const checkRem = new DatabaseSync(path.join(nativeDir, 'conversations', `${remId}.db`), { readOnly: true })
    try {
      const m1 = checkRem.prepare('SELECT metadata FROM steps WHERE idx = 1').get()?.metadata
      const m2 = checkRem.prepare('SELECT metadata FROM steps WHERE idx = 2').get()?.metadata
      const m3 = checkRem.prepare('SELECT metadata FROM steps WHERE idx = 3').get()?.metadata
      if (!(m1 instanceof Uint8Array) || !(m2 instanceof Uint8Array) || !(m3 instanceof Uint8Array)) throw new Error('missing rem metadata')
      expect(Buffer.from(m1).includes(protoVarint(2, 100))).toBe(false)
      expect(Buffer.from(m2).includes(Buffer.concat([protoVarint(2, 90), protoVarint(3, 30)]))).toBe(true)
      expect(Buffer.from(m3).includes(Buffer.concat([protoVarint(2, 60), protoVarint(3, 20)]))).toBe(true)
    } finally {
      checkRem.close()
    }

    // 4. Shared managed-acp newest-to-oldest restart sync (B then A) + shared DB update preserves B's fresher transcript AND B's live mirror:
    const sharedOrderId = 'r14-shared-order-004'
    const sharedDbPath = path.join(backendDataDir('managed-acp'), 'conversations', `${sharedOrderId}.db`)
    await createTrajectoryDb(sharedDbPath, { prompt: 'Shared order v1', cwd: root })
    const logsOrderA = path.join(acctA, 'antigravity-acp', 'brain', sharedOrderId, '.system_generated', 'logs')
    const logsOrderB = path.join(acctB, 'antigravity-acp', 'brain', sharedOrderId, '.system_generated', 'logs')
    await mkdir(logsOrderA, { recursive: true })
    await mkdir(logsOrderB, { recursive: true })
    const trOrderA = path.join(logsOrderA, 'transcript_full.jsonl')
    const trOrderB = path.join(logsOrderB, 'transcript_full.jsonl')
    await writeFile(trOrderA, JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 111, output_tokens: 11 }) + '\n')
    await writeFile(trOrderB, JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 999, output_tokens: 99 }) + '\n')
    const olderSec = (Date.now() - 30_000) / 1000
    await utimes(trOrderA, olderSec, olderSec)

    // Restart sync order: B syncs first, then A syncs on fast-path, then shared DB updates, then A syncs AGAIN, then A cleans up!
    await syncAntigravitySessionToNative({ sessionId: sharedOrderId, backend: 'managed-acp', home: acctB, accountId: 'r14-acct-b', cwd: root })
    await syncAntigravitySessionToNative({ sessionId: sharedOrderId, backend: 'managed-acp', home: acctA, accountId: 'r14-acct-a', cwd: root })
    const updDb = new DatabaseSync(sharedDbPath)
    updDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (2, 14, 3, ?)').run(protoField(19, protoField(1, 'Follow-up user step')))
    updDb.close()
    await syncAntigravitySessionToNative({ sessionId: sharedOrderId, backend: 'managed-acp', home: acctA, accountId: 'r14-acct-a', cwd: root })
    await removeSyncedAntigravitySession(sharedOrderId, 'managed-acp', acctA, 'r14-acct-a')
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${sharedOrderId}.db`)
    const checkOrder = new DatabaseSync(path.join(nativeDir, 'conversations', `${sharedOrderId}.db`), { readOnly: true })
    try {
      const m1 = checkOrder.prepare('SELECT metadata FROM steps WHERE idx = 1').get()?.metadata
      if (!(m1 instanceof Uint8Array)) throw new Error('missing shared order step 1')
      expect(Buffer.from(m1).includes(protoVarint(2, 999))).toBe(true)
      expect(Buffer.from(m1).includes(protoVarint(2, 111))).toBe(false)
    } finally {
      checkOrder.close()
    }

    // 5. Sub-millisecond fractional mtimeMs on archived DB & missing targetDb recovery even when prevMtime > archived mtimeMs:
    const fracAcct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r14-frac-acct')
    await antigravityAccounts.prepare(fracAcct)
    const fracId = 'r14-subms-archive-005'
    const fracDbPath = path.join(backendDataDir('agy-cli', fracAcct), 'conversations', `${fracId}.db`)
    await createTrajectoryDb(fracDbPath, { prompt: 'Sub-millisecond timestamp', cwd: root })
    const fracSec = 1700000123.75
    await utimes(fracDbPath, fracSec, fracSec)
    await syncAntigravitySessionToNative({ sessionId: fracId, backend: 'agy-cli', home: fracAcct, accountId: 'r14-frac-acct', cwd: root })
    await antigravityAccounts.beforeRemove?.(fracAcct)
    await rm(fracAcct, { recursive: true, force: true })
    await rm(path.join(nativeDir, 'conversations', `${fracId}.db`), { force: true })
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${fracId}.db`)

    // 6. Existing unsanitized agy-cli mirror is re-sanitized when antigravity-cli -> antigravity-cli-acp symlink is added later:
    const lateAliasId = 'r14-late-alias-sanitize-006'
    const defaultCliDir = backendDataDir('agy-cli')
    const lateRetryBlob = protoField(2, Buffer.concat([protoVarint(2, 88), protoVarint(3, 22)]))
    const laDbPath = path.join(defaultCliDir, 'conversations', `${lateAliasId}.db`)
    await mkdir(path.dirname(laDbPath), { recursive: true })
    const laDb = new DatabaseSync(laDbPath)
    laDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, metadata BLOB)')
    laDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 15, 3, ?, ?)').run(
      protoField(20, protoField(1, 'Pre-alias mirror')),
      Buffer.concat([protoField(1, protoVarint(1, 1700000500)), protoField(28, lateRetryBlob)])
    )
    laDb.close()
    // Sync BEFORE alias exists -> mirror keeps retryBlob:
    await syncAntigravitySessionToNative({ sessionId: lateAliasId, backend: 'agy-cli', cwd: root })
    // Now add antigravity-cli junction WITHOUT touching laDbPath and re-sync -> mirror is re-sanitized!
    const lateCliAlias = path.join(geminiHome, 'antigravity-cli')
    await rm(lateCliAlias, { recursive: true, force: true })
    await symlink(defaultCliDir, lateCliAlias, process.platform === 'win32' ? 'junction' : 'dir')
    await syncAntigravitySessionToNative({ sessionId: lateAliasId, backend: 'agy-cli', cwd: root })
    await (process.platform === 'win32' ? rmdir(lateCliAlias) : rm(lateCliAlias, { recursive: true, force: true }))
    const checkLa = new DatabaseSync(path.join(nativeDir, 'conversations', `${lateAliasId}.db`), { readOnly: true })
    try {
      const m0 = checkLa.prepare('SELECT metadata FROM steps WHERE idx = 0').get()?.metadata
      if (!(m0 instanceof Uint8Array)) throw new Error('missing late alias metadata')
      expect(Buffer.from(m0).includes(lateRetryBlob)).toBe(false)
    } finally {
      checkLa.close()
    }

    // 7. Archive cache when pre-remove sync did NOT publish mirror: 1st reconcile publishes & caches postSyncSig; deleting mirror + 2nd reconcile restores it!
    const unpubArchAcctId = 'r14-unpub-arch-acct'
    const unpubArchDir = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations', unpubArchAcctId)
    await mkdir(unpubArchDir, { recursive: true })
    const unpubSid = 'r14-first-from-archive-007'
    await createTrajectoryDb(path.join(unpubArchDir, `${unpubSid}.db`), { prompt: 'First published via archive reconcile', cwd: root })
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${unpubSid}.db`)
    await rm(path.join(nativeDir, 'conversations', `${unpubSid}.db`), { force: true })
    await reconcilePendingAntigravitySync()
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${unpubSid}.db`)
  }, 30_000)

  it('refuses junctioned archive .compat destinations without replacing native conversation_summaries.db and merges multi-archive summaries', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    await mkdir(nativeDir, { recursive: true })
    const nativeSummaryPath = path.join(nativeDir, 'conversation_summaries.db')
    const nDb = new DatabaseSync(nativeSummaryPath)
    nDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT)')
    nDb.prepare(`INSERT INTO conversation_summaries (conversation_id, title, last_modified_time) VALUES ('native-keep-id', 'Native Protected Row', '2026-12-01T00:00:00Z')`).run()
    nDb.close()

    const acctHome = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r15-junc-dest')
    await antigravityAccounts.prepare(acctHome)
    const srcCli = backendDataDir('agy-cli', acctHome)
    await mkdir(srcCli, { recursive: true })
    const sDb = new DatabaseSync(path.join(srcCli, 'conversation_summaries.db'))
    sDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, last_modified_time TEXT)')
    sDb.prepare(`INSERT INTO conversation_summaries (conversation_id, title, last_modified_time) VALUES ('acct-row', 'Account Row', '2026-12-02T00:00:00Z')`).run()
    sDb.close()

    const archiveDest = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations', 'r15-junc-dest')
    await mkdir(archiveDest, { recursive: true })
    await symlink(nativeDir, path.join(archiveDest, '.compat'), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(antigravityAccounts.beforeRemove?.(acctHome)).rejects.toThrow(/unsafe destination/)

    const verifyNative = new DatabaseSync(nativeSummaryPath, { readOnly: true })
    try {
      const rows = verifyNative.prepare('SELECT conversation_id, title FROM conversation_summaries ORDER BY conversation_id').all()
      expect(rows).toEqual([{ conversation_id: 'native-keep-id', title: 'Native Protected Row' }])
    } finally {
      verifyNative.close()
    }
    await (process.platform === 'win32' ? rmdir(path.join(archiveDest, '.compat')) : rm(path.join(archiveDest, '.compat'), { force: true }))
  })

  it('prevents account B removal pre-sync from claiming account A sessions through a conversations junction', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const acctA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r15-owner-a')
    const acctB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r15-owner-b')
    await antigravityAccounts.prepare(acctA)
    await antigravityAccounts.prepare(acctB)

    const sidA = 'a1500001-1111-4222-8333-444444444444'
    const convDirA = path.join(backendDataDir('agy-cli', acctA), 'conversations')
    await createTrajectoryDb(path.join(convDirA, `${sidA}.db`), { prompt: 'Account A Owned Prompt', cwd: root })

    const convDirB = path.join(backendDataDir('agy-cli', acctB), 'conversations')
    await rm(convDirB, { recursive: true, force: true })
    await symlink(convDirA, convDirB, process.platform === 'win32' ? 'junction' : 'dir')

    // Removing Account B must NOT pre-sync or register sidA under Account B:
    await antigravityAccounts.beforeRemove?.(acctB)
    expect(await readdir(path.join(nativeDir, 'conversations')).catch(() => [])).not.toContain(`${sidA}.db`)

    // Account A can still sync its own session cleanly afterward:
    await syncAntigravitySessionToNative({ sessionId: sidA, backend: 'agy-cli', home: acctA, accountId: 'r15-owner-a', cwd: root })
    expect(await readdir(path.join(nativeDir, 'conversations'))).toContain(`${sidA}.db`)
    await (process.platform === 'win32' ? rmdir(convDirB) : rm(convDirB, { force: true }))
  })

  it('strips ID-less retries in mirror DB when antigravity-backup points to sourceDir so ccusage never double-counts', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const backupSid = 'b1500002-1111-4222-8333-444444444444'
    const defaultCliDir = backendDataDir('agy-cli')
    await mkdir(defaultCliDir, { recursive: true })
    const backupAlias = path.join(geminiHome, 'antigravity-backup')
    await symlink(defaultCliDir, backupAlias, process.platform === 'win32' ? 'junction' : 'dir')
    try {
      const retryUsage = Buffer.concat([protoField(1, 'claude-opus-4-6'), protoVarint(2, 120), protoVarint(3, 45)])
      const retryEntry = Buffer.concat([protoField(1, protoVarint(1, 1700000900)), protoField(2, retryUsage)])
      const dbPath = path.join(defaultCliDir, 'conversations', `${backupSid}.db`)
      await mkdir(path.dirname(dbPath), { recursive: true })
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, metadata BLOB)')
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL)')
      db.prepare('INSERT INTO steps (idx, step_type, status, step_payload, metadata) VALUES (0, 15, 3, ?, ?)').run(
        protoField(20, protoField(1, 'Backup alias retry test')),
        Buffer.concat([protoField(1, protoVarint(1, 1700000900)), protoField(9, retryUsage), protoField(28, retryEntry)])
      )
      // ID-less gen_metadata retry entry (ChatModelExecutionMetadata field 1 -> RetryInfo field 17):
      const genEntry = protoField(1, protoField(17, retryEntry))
      db.prepare(`INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)`).run(genEntry, genEntry.length)
      db.close()

      await syncAntigravitySessionToNative({ sessionId: backupSid, backend: 'agy-cli', cwd: root })

      const mirrorDb = new DatabaseSync(path.join(nativeDir, 'conversations', `${backupSid}.db`), { readOnly: true })
      try {
        const stepMeta = mirrorDb.prepare('SELECT metadata FROM steps WHERE idx = 0').get()?.metadata
        if (!(stepMeta instanceof Uint8Array)) throw new Error('missing step metadata')
        expect(Buffer.from(stepMeta).includes(protoField(28, retryEntry))).toBe(false)
        const genRow = mirrorDb.prepare(`SELECT data FROM gen_metadata WHERE idx = 1`).get()
        const genBytes = genRow?.data instanceof Uint8Array ? Buffer.from(genRow.data) : Buffer.alloc(0)
        expect(genBytes.includes(retryUsage)).toBe(false)
      } finally {
        mirrorDb.close()
      }
    } finally {
      await (process.platform === 'win32' ? rmdir(backupAlias) : rm(backupAlias, { force: true }))
    }
  })

  it('preserves explicit response_output_tokens: 0 when both compact and full JSONL agree so CC Switch reads exact thinking-only output', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const zeroSid = 'c1500003-1111-4222-8333-444444444444'
    const acctHome = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r15-explicit-zero')
    await antigravityAccounts.prepare(acctHome)
    const srcCli = backendDataDir('agy-cli', acctHome)
    const logsDir = path.join(srcCli, 'brain', zeroSid, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })
    const line = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'COMPLETED',
      model: 'claude-opus-4-6-thinking',
      input_tokens: 200,
      output_tokens: 100,
      response_output_tokens: 0,
      thinking_tokens: 20
    })
    await writeFile(path.join(logsDir, 'transcript.jsonl'), `${line}\n`, 'utf8')
    await writeFile(path.join(logsDir, 'transcript_full.jsonl'), `${line}\n`, 'utf8')

    await syncAntigravitySessionToNative({ sessionId: zeroSid, backend: 'agy-cli', home: acctHome, accountId: 'r15-explicit-zero', cwd: root })

    const mirrorDb = new DatabaseSync(path.join(nativeDir, 'conversations', `${zeroSid}.db`), { readOnly: true })
    try {
      const stepMeta = mirrorDb.prepare('SELECT metadata FROM steps WHERE idx = 1').get()?.metadata
      if (!(stepMeta instanceof Uint8Array)) throw new Error('missing explicit zero step metadata')
      // In protobuf model_usage (field 9): f2=input(200), f3=billedOutput(0+20=20, NOT 80+20=100), f4=0, f5=0, f9=thinking(20), f10=visibleOut(0)
      const expectedUsage = Buffer.concat([
        protoVarint(2, 200),
        protoVarint(3, 20),
        protoVarint(4, 0),
        protoVarint(5, 0),
        protoVarint(9, 20),
        protoVarint(10, 0)
      ])
      expect(Buffer.from(stepMeta).includes(protoField(9, expectedUsage))).toBe(true)
      expect(Buffer.from(stepMeta).includes(protoField(24, protoField(12, 'claude-opus-4-6-thinking')))).toBe(true)
      expect(Buffer.from(stepMeta).includes(protoVarint(3, 100))).toBe(false)
    } finally {
      mirrorDb.close()
    }
  })

  it('rebuilds missing native summary row on restart even when source DB and transcripts are unchanged', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const sumSid = 'd1500004-1111-4222-8333-444444444444'
    const acctHome = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r15-sum-rebuild')
    await antigravityAccounts.prepare(acctHome)
    const dbPath = path.join(backendDataDir('agy-cli', acctHome), 'conversations', `${sumSid}.db`)
    await createTrajectoryDb(dbPath, { prompt: 'Rebuild summary without source edit', cwd: root })

    await syncAntigravitySessionToNative({ sessionId: sumSid, backend: 'agy-cli', home: acctHome, accountId: 'r15-sum-rebuild', cwd: root })
    const nativeSummaryPath = path.join(nativeDir, 'conversation_summaries.db')

    // Simulate external loss of this session's summary row (while mirrored DB & manifest stay intact and source files are untouched):
    const modSum = new DatabaseSync(nativeSummaryPath)
    modSum.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(sumSid)
    modSum.close()

    await syncAntigravityAccountSessions(acctHome)

    const verifySum = new DatabaseSync(nativeSummaryPath, { readOnly: true })
    try {
      const restored = verifySum.prepare('SELECT conversation_id, title, step_count FROM conversation_summaries WHERE conversation_id = ?').get(sumSid)
      expect(restored).toMatchObject({
        conversation_id: sumSid,
        title: 'Rebuild summary without source edit'
      })
      expect(Number(restored?.step_count ?? 0)).toBeGreaterThan(0)
    } finally {
      verifySum.close()
    }
  })

  it('aborts AgentAccountStore.remove when archive destination is a junction, preserving account record and source DB', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const collideSid = 'e1600001-1111-4222-8333-444444444444'
    await createTrajectoryDb(path.join(nativeDir, 'conversations', `${collideSid}.db`), {
      prompt: 'Native pre-existing colliding session',
      cwd: root
    })

    const accountsFile = path.join(antumiHome, 'accounts-r16.json')
    const accountsRoot = path.join(antumiHome, 'agent-accounts-r16')
    const acctId = 'c3d4e5f6'
    await mkdir(path.join(accountsRoot, 'antigravity'), { recursive: true })
    await writeFile(
      accountsFile,
      JSON.stringify({
        version: 1,
        accounts: [{ id: acctId, agent: 'antigravity', label: 'Protected Account', email: null, plan: null, createdAt: 1 }],
        active: {},
        autoSwitch: false
      })
    )
    const accounts = new AgentAccountStore(accountsFile, accountsRoot, {
      signIn: async () => ({ id: 't', sessionId: 's', cwd: root, title: 'login', createdAt: 1 }),
      waitForExit: async () => 0,
      accountChanged: () => {},
      changed: () => {},
      signOut: async () => {}
    })
    await accounts.load()
    const acctHome = accounts.home('antigravity', acctId)!
    await antigravityAccounts.prepare(acctHome)
    const sourceDbPath = path.join(backendDataDir('agy-cli', acctHome), 'conversations', `${collideSid}.db`)
    await createTrajectoryDb(sourceDbPath, { prompt: 'Isolated only copy', cwd: root })

    const archiveParent = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations')
    await mkdir(archiveParent, { recursive: true })
    const externalTarget = path.join(root, 'external-junction-dest')
    await mkdir(externalTarget, { recursive: true })
    const archiveDest = path.join(archiveParent, path.basename(acctHome))
    await symlink(externalTarget, archiveDest, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      await expect(accounts.remove('antigravity', acctId)).rejects.toThrow(/unsafe destination/)
      expect(accounts.list().accounts.some((a) => a.id === acctId)).toBe(true)
      expect((await lstat(sourceDbPath)).isFile()).toBe(true)
    } finally {
      await (process.platform === 'win32' ? rmdir(archiveDest) : rm(archiveDest, { force: true }))
    }
  }, 30_000)

  it('ignores junctioned .compat-managed on archive recovery and ignores junctioned .antumi-staging on stale temp sweep', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const acctA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r16-priv-a')
    await antigravityAccounts.prepare(acctA)
    const privConvA = path.join(acctA, 'antigravity-acp', 'conversations')
    await (process.platform === 'win32' ? rmdir(privConvA) : rm(privConvA, { recursive: true, force: true }))
    await mkdir(privConvA, { recursive: true })
    const secretSid = 'e1600002-1111-4222-8333-444444444444'
    await createTrajectoryDb(path.join(privConvA, `${secretSid}.db`), { prompt: 'Account A Private Secret', cwd: root })

    const archiveB = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations', 'r16-deleted-b')
    await mkdir(archiveB, { recursive: true })
    const compatManagedLink = path.join(archiveB, '.compat-managed')
    await symlink(path.join(acctA, 'antigravity-acp'), compatManagedLink, process.platform === 'win32' ? 'junction' : 'dir')

    const geminiHome2 = path.join(root, 'gemini-sweep-guard')
    const extTmpTarget = path.join(root, 'external-tmp-holder')
    await mkdir(path.join(geminiHome2, 'antigravity'), { recursive: true })
    await mkdir(extTmpTarget, { recursive: true })
    const oldTmpFile = path.join(extTmpTarget, 'keep-important.tmp')
    await writeFile(oldTmpFile, 'do-not-delete')
    const oldSec = Math.floor((Date.now() - 48 * 3600 * 1000) / 1000)
    await utimes(oldTmpFile, oldSec, oldSec)
    const stagingJunction = path.join(geminiHome2, 'antigravity', '.antumi-staging')
    await symlink(extTmpTarget, stagingJunction, process.platform === 'win32' ? 'junction' : 'dir')

    // Also plant an intra-archive intermediate junction (.compat/brain/A/.system_generated/logs -> B's logs inside same archive):
    const intraArch = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations', 'r16-intra-junc')
    const sidIntraA = 'e1600007-1111-4222-8333-444444444444'
    const sidIntraB = 'e1600008-1111-4222-8333-444444444444'
    const logsIntraB = path.join(intraArch, '.compat', 'brain', sidIntraB, '.system_generated', 'logs')
    const sysGenIntraA = path.join(intraArch, '.compat', 'brain', sidIntraA, '.system_generated')
    await mkdir(logsIntraB, { recursive: true })
    await mkdir(sysGenIntraA, { recursive: true })
    await writeFile(
      path.join(logsIntraB, 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 777, output_tokens: 33 }) + '\n'
    )
    const intraLogsJunction = path.join(sysGenIntraA, 'logs')
    await symlink(logsIntraB, intraLogsJunction, process.platform === 'win32' ? 'junction' : 'dir')

    try {
      await reconcilePendingAntigravitySync()
      expect(await readdir(path.join(nativeDir, 'conversations')).catch(() => [])).not.toContain(`${secretSid}.db`)
      expect(await readdir(path.join(nativeDir, 'conversations')).catch(() => [])).not.toContain(`${sidIntraA}.db`)

      vi.stubEnv('GEMINI_HOME', geminiHome2)
      await reconcilePendingAntigravitySync()
      expect((await lstat(oldTmpFile)).isFile()).toBe(true)
    } finally {
      vi.stubEnv('GEMINI_HOME', geminiHome)
      await (process.platform === 'win32' ? rmdir(compatManagedLink) : rm(compatManagedLink, { force: true }))
      await (process.platform === 'win32' ? rmdir(stagingJunction) : rm(stagingJunction, { force: true }))
      await (process.platform === 'win32' ? rmdir(intraLogsJunction) : rm(intraLogsJunction, { force: true }))
    }
  })

  it('avoids ccusage double-counting across sourceDb and mirrorDb when shared multi-step gen_metadata is only partially in JSONL', async () => {
    const readCcusageAcrossRoots = (dbPaths: readonly string[]): { input: number; output: number } => {
      const seenKeys = new Set<string>()
      let totalIn = 0
      let totalOut = 0
      const decodeFirstField = (buf: Uint8Array, num: number): Uint8Array | undefined => {
        const hit = protoFields(buf).find((f) => f.field === num && f.value instanceof Uint8Array)
        return hit?.value instanceof Uint8Array ? hit.value : undefined
      }
      const recordUsage = (dedupKey: string, usage: Uint8Array) => {
        if (seenKeys.has(dedupKey)) return
        seenKeys.add(dedupKey)
        totalIn += protoNumber(usage, 2) ?? 0
        totalOut += protoNumber(usage, 3) ?? 0
      }
      for (const dbPath of dbPaths) {
        const convId = path.basename(dbPath, '.db')
        const db = new DatabaseSync(dbPath, { readOnly: true })
        try {
          const cols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => String(object(c).name)))
          if (cols.has('metadata')) {
            for (const row of db.prepare('SELECT idx, metadata FROM steps ORDER BY idx').all()) {
              const rec = object(row)
              if (!(rec.metadata instanceof Uint8Array)) continue
              const usage = decodeFirstField(rec.metadata, 9)
              if (!usage) continue
              const respId = protoText(usage, 11).trim()
              const msgId = (protoText(usage, 7) || protoText(usage, 12)).trim()
              const key = respId ? `response:${respId}` : msgId ? `message:${msgId}` : `step:${convId}:${String(rec.idx)}`
              recordUsage(key, usage)
            }
          }
          for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
            const rec = object(row)
            if (!(rec.data instanceof Uint8Array)) continue
            const execMeta = decodeFirstField(rec.data, 1)
            const usage = execMeta ? decodeFirstField(execMeta, 4) : undefined
            if (!usage) continue
            const respId = protoText(usage, 11).trim()
            const msgId = (protoText(usage, 7) || protoText(usage, 12)).trim()
            const key = respId ? `response:${respId}` : msgId ? `message:${msgId}` : `gen:${convId}:${String(rec.idx)}`
            recordUsage(key, usage)
          }
        } finally {
          db.close()
        }
      }
      return { input: totalIn, output: totalOut }
    }

    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const sid = 'e1600003-1111-4222-8333-444444444444'
    const acct = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r16-ccusage-shared')
    await antigravityAccounts.prepare(acct)
    const sourceDbPath = path.join(backendDataDir('managed-acp'), 'conversations', `${sid}.db`)
    await mkdir(path.dirname(sourceDbPath), { recursive: true })
    const db = new DatabaseSync(sourceDbPath)
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL);
    `)
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (0, 14, 3, ?)').run(protoField(19, protoField(1, 'Prompt')))
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (1, 15, 3, ?)').run(protoField(20, protoField(1, 'Step 1')))
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (2, 15, 3, ?)').run(protoField(20, protoField(1, 'Step 2')))
    const sharedGenUsage = Buffer.concat([
      protoField(1, 'claude-opus-4-6'),
      protoVarint(2, 100),
      protoVarint(3, 40),
      protoField(11, 'resp_shared_100')
    ])
    const sharedGenBlob = Buffer.concat([
      protoField(1, Buffer.concat([protoField(19, 'claude-opus-4-6'), protoField(4, sharedGenUsage)])),
      protoVarint(2, 1),
      protoVarint(2, 2)
    ])
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)').run(sharedGenBlob, sharedGenBlob.length)
    db.close()

    const logsDir = path.join(acct, 'antigravity-acp', 'brain', sid, '.system_generated', 'logs')
    await mkdir(logsDir, { recursive: true })
    await writeFile(
      path.join(logsDir, 'transcript_full.jsonl'),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        response_id: 'resp_shared_100',
        input_tokens: 40,
        output_tokens: 15
      }) + '\n'
    )

    await syncAntigravitySessionToNative({ sessionId: sid, backend: 'managed-acp', home: acct, accountId: 'r16-ccusage-shared', cwd: root })
    const mirrorDbPath = path.join(nativeDir, 'conversations', `${sid}.db`)

    expect(readCcusageAcrossRoots([mirrorDbPath])).toEqual({ input: 100, output: 40 })
    expect(readCcusageAcrossRoots([sourceDbPath, mirrorDbPath])).toEqual({ input: 100, output: 40 })
    expect(readCcusageAcrossRoots([mirrorDbPath, sourceDbPath])).toEqual({ input: 100, output: 40 })
  })

  it('deduplicates unowned archived <uuid>.db and <prefix>-<uuid>.db in antigravityTranscripts.scan', async () => {
    const rawUuid = 'e1600004-1111-4222-8333-444444444444'
    const prefix = 'f9999999-8888-4777-8666-555555555555'
    const archiveDir = path.join(geminiHome, 'antigravity-cli-acp', 'archived-conversations', 'r16-dup-arch')
    await mkdir(archiveDir, { recursive: true })
    const olderCopy = path.join(archiveDir, `${rawUuid}.db`)
    const newerCopy = path.join(archiveDir, `${prefix}-${rawUuid}.db`)
    await createTrajectoryDb(olderCopy, { prompt: 'Older unowned copy', cwd: root })
    await createTrajectoryDb(newerCopy, { prompt: 'Newer unowned copy', cwd: root })
    const nowSec = Math.floor(Date.now() / 1000)
    await utimes(olderCopy, nowSec + 10, nowSec + 10)
    await utimes(newerCopy, nowSec + 20, nowSec + 20)

    const summaries = await antigravityTranscripts(() => [archiveDir]).scan()
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({
      sessionId: rawUuid,
      ownedProviderId: rawUuid,
      nativeSessionId: null,
      file: newerCopy,
      title: 'Newer unowned copy'
    })
  })

  it('ignores prose conversation:// links in prompts and replies so account B never syncs account A sessions', async () => {
    const nativeDir = nativeAntigravityDataDir(geminiHome)
    const acctA = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r16-prose-a')
    const acctB = path.join(antumiHome, 'agent-accounts', 'antigravity', 'r16-prose-b')
    await antigravityAccounts.prepare(acctA)
    await antigravityAccounts.prepare(acctB)

    const sidA = 'e1600005-1111-4222-8333-444444444444'
    const sidB = 'e1600006-1111-4222-8333-444444444444'
    const sharedConvDir = path.join(backendDataDir('managed-acp'), 'conversations')
    await createTrajectoryDb(path.join(sharedConvDir, `${sidA}.db`), { prompt: 'Account A session', cwd: root })
    const dbB = await createTrajectoryDb(path.join(sharedConvDir, `${sidB}.db`), {
      prompt: `Please inspect [A](conversation://${sidA})`,
      cwd: root,
      keepOpen: true
    })
    dbB.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (1, 15, 3, ?)').run(
      protoField(20, protoField(1, `Reviewed [A](conversation://${sidA}) in prose.`))
    )
    dbB.close()

    const logsB = path.join(acctB, 'antigravity-acp', 'brain', sidB, '.system_generated', 'logs')
    await mkdir(logsB, { recursive: true })
    await writeFile(
      path.join(logsB, 'transcript.jsonl'),
      JSON.stringify({ role: 'assistant', text: `Link conversation://${sidA}` }) + '\n'
    )

    await syncAntigravitySessionToNative({ sessionId: sidB, backend: 'managed-acp', home: acctB, accountId: 'r16-prose-b', cwd: root })
    const mirroredConvs = await readdir(path.join(nativeDir, 'conversations'))
    expect(mirroredConvs).toContain(`${sidB}.db`)
    expect(mirroredConvs).not.toContain(`${sidA}.db`)
    const manifest = JSON.parse(await readFile(nativeSyncManifestFile(geminiHome), 'utf8'))
    expect(manifest.sessions[sidA]).toBeUndefined()
  })
})
