import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { daemonSchemas } from '@antumi/protocol/node'
import { createSessionHost } from './session-host'

const observed = vi.hoisted((): { env: NodeJS.ProcessEnv } => ({ env: {} }))
vi.mock('node-pty', () => ({
  spawn: (_command: string, _args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
    observed.env = env
    return { onData() {}, onExit() {} }
  }
}))
vi.mock('./pipe-session', () => ({ startPipe: () => ({}) }))

describe('agent temp recovery', () => {
  it('keeps the launch id on PTY, pipe and clean pipe sessions for reconnect', () => {
    const { handlers } = createSessionHost(() => {})
    const env = { TEMP: 'isolated', TMP: 'isolated', TMPDIR: 'isolated' }
    const launch = { command: process.execPath, args: [], cwd: process.cwd(), env, unsetEnv: Object.keys(env), agent: 'codex' as const }
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    handlers.spawn({ ...launch, tempId: ids[0], cols: 80, rows: 24 })
    expect(observed.env).toMatchObject(env)
    handlers.spawnPipe({ ...launch, tempId: ids[1] })
    handlers.spawnPipeClean({ ...launch, tempId: ids[2] })
    const { sessions } = daemonSchemas.list.result.parse(handlers.list({}))
    expect(sessions.map((session) => session.tempId)).toEqual(ids)
  })
})
