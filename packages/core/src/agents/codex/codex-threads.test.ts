import { afterEach, describe, expect, it } from 'vitest'
import { codexTerminalEnv } from './codex-threads'

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const session = process.env.WT_SESSION

afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  if (session === undefined) delete process.env.WT_SESSION
  else process.env.WT_SESSION = session
})

describe('codexTerminalEnv', () => {
  it('gives Codex a Windows Terminal session on Windows when Antumi has none', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    delete process.env.WT_SESSION
    const terminal = codexTerminalEnv()
    expect(terminal.env.WT_SESSION).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(terminal.unsetEnv).toContain('TERM_PROGRAM')
  })

  it('keeps an existing Windows Terminal session and other platforms as they are', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    process.env.WT_SESSION = 'existing'
    expect(codexTerminalEnv()).toEqual({ env: {}, unsetEnv: [] })
    Object.defineProperty(process, 'platform', { value: 'linux' })
    delete process.env.WT_SESSION
    expect(codexTerminalEnv()).toEqual({ env: {}, unsetEnv: [] })
  })
})
