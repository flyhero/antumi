import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { OPENHARMONY_USER_INFO_NODE_OPTIONS, withOpenHarmonyUserInfoEnv } from './openharmony-user-info'

function runWithMissingPasswd(script: string, options: { module?: boolean } = {}): SpawnSyncReturns<string> {
  const dir = mkdtempSync(join(tmpdir(), 'antumi-user-info-'))
  try {
    const stub = join(dir, 'missing-passwd.cjs')
    writeFileSync(stub, [
      "const os = require('node:os')",
      'os.userInfo = () => {',
      "  const error = new Error('uv_os_get_passwd returned ENOENT')",
      "  error.code = 'ERR_SYSTEM_ERROR'",
      '  throw error',
      '}',
      ''
    ].join('\n'))
    const env = withOpenHarmonyUserInfoEnv({}, 'openharmony', '')
    return spawnSync(process.execPath, [
      '--require', stub,
      ...(options.module ? ['--input-type=module'] : []),
      '-e', script
    ], {
      env: { ...process.env, ...env },
      encoding: 'utf8'
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function expectFallback(child: SpawnSyncReturns<string>) {
  expect(child.status, child.stderr).toBe(0)
  expect(JSON.parse(child.stdout)).toEqual({
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    username: process.env.USER || process.env.LOGNAME || 'antumi',
    homedir: homedir(),
    shell: null
  })
}

describe('OpenHarmony userInfo preload', () => {
  it('leaves other platforms untouched', () => {
    expect(withOpenHarmonyUserInfoEnv({ FOO: 'bar' }, 'linux', '--no-warnings')).toEqual({ FOO: 'bar' })
  })

  it('adds the preload to the existing NODE_OPTIONS once', () => {
    const first = withOpenHarmonyUserInfoEnv({ FOO: 'bar' }, 'openharmony', '--no-warnings')
    expect(first).toEqual({ FOO: 'bar', NODE_OPTIONS: `--no-warnings ${OPENHARMONY_USER_INFO_NODE_OPTIONS}` })
    expect(withOpenHarmonyUserInfoEnv(first, 'openharmony', '')).toEqual(first)
    expect(withOpenHarmonyUserInfoEnv({ NODE_OPTIONS: '--trace-warnings' }, 'openharmony', '--no-warnings'))
      .toEqual({ NODE_OPTIONS: `--trace-warnings ${OPENHARMONY_USER_INFO_NODE_OPTIONS}` })
  })

  it.skipIf(process.platform === 'win32')('lets Node read userInfo without a passwd entry', () => {
    const env = withOpenHarmonyUserInfoEnv({}, 'openharmony', '')
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require("node:os").userInfo()))'], {
      env: { ...process.env, ...env },
      encoding: 'utf8'
    })
    expect(child.status, child.stderr).toBe(0)
    expect(JSON.parse(child.stdout)).toMatchObject({ uid: process.getuid?.(), gid: process.getgid?.() })
  })

  it.skipIf(process.platform === 'win32')('falls back when the passwd lookup fails', () => {
    expectFallback(runWithMissingPasswd('process.stdout.write(JSON.stringify(require("node:os").userInfo()))'))
  })

  it.skipIf(process.platform === 'win32')('applies the fallback to named imports from node:os', () => {
    expectFallback(runWithMissingPasswd(
      'import { userInfo } from "node:os"; process.stdout.write(JSON.stringify(userInfo()))',
      { module: true }
    ))
  })
})
