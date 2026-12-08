import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { hermesTranscripts } from './hermes-transcripts'

const made: string[] = []
afterEach(async () => {
  await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function database(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'antumi-hermes-transcripts-'))
  made.push(dir)
  const file = path.join(dir, 'state.db')
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT, cwd TEXT, title TEXT, title_source TEXT,
      started_at REAL NOT NULL, last_activity_at REAL, message_count INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, parent_session_id TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT,
      api_content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT,
      timestamp REAL NOT NULL, reasoning TEXT, reasoning_content TEXT,
      display_kind TEXT, message_uid TEXT
    );
    INSERT INTO sessions VALUES
      ('s1', 'cli', '/work', 'Named title', 'user', 1700000000, 1700000100, 4, 0, 0, NULL),
      ('s2', 'cli', NULL, NULL, 'derived', 1699000000, NULL, 1, 0, 0, NULL),
      ('s3', 'cli', '/work', 'Hidden', NULL, 1698000000, 1698000100, 1, 1, 0, NULL),
      ('s4', 'cli', '/work', 'Archived', NULL, 1697000000, 1697000100, 1, 0, 1, NULL),
      ('s5', 'cli', '/work', 'Child', NULL, 1696000000, 1696000100, 1, 0, 0, 's1'),
      ('s6', 'cli', '/work', 'No user', NULL, 1695000000, 1695000100, 1, 0, 0, NULL),
      ('s7', 'cli', '/work', 'Empty', NULL, 1694000000, 1694000100, 0, 0, 0, NULL);
    INSERT INTO messages (session_id, role, content, api_content, tool_call_id, tool_calls, tool_name, timestamp, reasoning, display_kind, message_uid) VALUES
      ('s1', 'user', 'First prompt', NULL, NULL, NULL, NULL, 1700000001, NULL, NULL, 'u1'),
      ('s1', 'assistant', 'Hello', NULL, NULL, '[{"id":"call-1","type":"function","function":{"name":"terminal","arguments":"{\\"command\\":\\"ls\\"}"}}]', NULL, 1700000002, 'thinking', NULL, 'a1'),
      ('s1', 'tool', '{"output":"files","exit_code":0,"error":null}', NULL, 'call-1', NULL, 'terminal', 1700000003, NULL, NULL, NULL),
      ('s1', 'assistant', 'hidden reply', NULL, NULL, NULL, NULL, 1700000004, NULL, 'hidden', 'a2'),
      ('s2', 'user', 'Hello from CLI', NULL, NULL, NULL, NULL, 1699000001, NULL, NULL, 'u2'),
      ('s3', 'user', 'Hidden session', NULL, NULL, NULL, NULL, 1698000001, NULL, NULL, 'u3'),
      ('s4', 'user', 'Archived session', NULL, NULL, NULL, NULL, 1697000001, NULL, NULL, 'u4'),
      ('s5', 'user', 'Child session', NULL, NULL, NULL, NULL, 1696000001, NULL, NULL, 'u5'),
      ('s6', 'assistant', 'No user message', NULL, NULL, NULL, NULL, 1695000001, NULL, NULL, 'a6');
  `)
  db.close()
  return file
}

describe('Hermes transcripts', () => {
  it('lists the sessions it ran, with their first prompt and the folders they ran in', async () => {
    const file = await database()
    const found = await hermesTranscripts(() => file).scan()
    expect(found.map((summary) => summary.sessionId)).toEqual(['s1', 's2'])
    expect(found[0]).toMatchObject({
      cwd: '/work', title: 'Named title', named: true, firstPrompt: 'First prompt',
      startedAt: 1_700_000_000_000, modifiedAt: 1_700_000_100_000, source: 'cli', file: `${file}#s1`
    })
    expect(found[1]).toMatchObject({ cwd: os.homedir(), title: 'Hello from CLI', named: false })
  })

  it('reads the user, reply, reasoning and tool call with its output', async () => {
    const file = await database()
    const source = hermesTranscripts(() => file)
    const [summary] = await source.scan()
    const transcript = await source.read(summary!.file)
    expect(transcript.entries.map((entry) => entry.item.kind)).toEqual(['user', 'assistant', 'reasoning', 'tool', 'turn'])
    expect(transcript.entries.find((entry) => entry.item.kind === 'tool')?.item).toMatchObject({
      name: 'terminal', output: 'files', status: 'done'
    })
    expect(transcript.entries.some((entry) => entry.item.kind === 'assistant' && entry.item.text === 'hidden reply')).toBe(false)
    expect(transcript.messages.map((message) => [message.role, message.text])).toEqual([
      ['user', 'First prompt'], ['assistant', 'Hello']
    ])
  })

  it('reads a session whose folder was never recorded', async () => {
    const file = await database()
    const source = hermesTranscripts(() => file)
    const found = await source.scan()
    const transcript = await source.read(found[1]!.file)
    expect(transcript.messages).toMatchObject([{ role: 'user', text: 'Hello from CLI' }])
  })

  it('offers nothing when Hermes has no state database', async () => {
    expect(await hermesTranscripts(() => path.join(os.tmpdir(), 'antumi-no-hermes-state.db')).scan()).toEqual([])
  })
})
