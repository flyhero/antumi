import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeTestNodeCommand } from '../../test-node-command'
// Entered through the registry, as core is: the adapter files reach it while they load.
import { adapterOf } from '..'
import { beginCliSignIn, cliLoginEnv, cliLoginFile, readCliLogin, signInPage } from './workbuddy-cli-signin'

const LOGIN = { account: { uid: 'u-1', nickname: '小明' }, auth: { accessToken: 'acc-1', refreshToken: 'ref-1', expiresAt: 1000, refreshExpiresAt: 2000, domain: 'www.workbuddy.cn' } }
const PAGE = 'https://www.workbuddy.cn/login?platform=CLI&state=s1'

// A CLI that signs in as the real one does over ACP: it names the page, then writes its login file. `then` says how it ends.
const cli = (then: string) => `
const fs = require('node:fs')
const say = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') say({ id, result: { authMethods: [{ id: 'internal' }] } })
  if (method !== 'authenticate') return
  fs.writeFileSync(process.env.SEEN, JSON.stringify({ params, env: process.env }))
  say({ method: '_codebuddy.ai/authUrl', params: { authUrl: '${PAGE}' } })
  ${then}
})`
const signsIn = `fs.writeFileSync(process.env.CODEBUDDY_AUTH_FILE_PATH, ${JSON.stringify(JSON.stringify(LOGIN))}); say({ id, result: {} })`

describe('the WorkBuddy sign-in its CLI makes and keeps', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), 'wb-cli-login-')) })
  afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })
  const run = (then: string) => beginCliSignIn(home, { SEEN: path.join(home, 'seen.json') }, { command: writeTestNodeCommand(home, 'stub-codebuddy', cli(then)) })
  const pending = () => readdirSync(home).filter((name) => name.startsWith('.sign-in-'))

  it('gives the page the CLI names, then the login it wrote, without the token that renews it', async () => {
    const started = await run(signsIn)
    expect(started.url).toBe(PAGE)
    expect(await started.done).toEqual({ access: 'acc-1', refresh: '', expires: 1000, refreshExpiresAt: 2000, domain: 'www.workbuddy.cn', uid: 'u-1', enterpriseId: '', name: '小明' })
    expect(JSON.parse(readFileSync(cliLoginFile(home), 'utf8'))).toEqual(LOGIN)
    expect(pending()).toEqual([])
    const seen = JSON.parse(readFileSync(path.join(home, 'seen.json'), 'utf8'))
    expect(seen.params).toEqual({ methodId: 'internal' })
    expect(seen.env.CODEBUDDY_AUTH_FILE_PATH).not.toBe(cliLoginFile(home))
  })

  it('leaves the login there was when a sign-in is given up, refused, or ends early', async () => {
    writeFileSync(cliLoginFile(home), JSON.stringify(LOGIN))
    const waiting = await run('')
    waiting.cancel()
    await expect(waiting.done).rejects.toThrow('已开始新的登录')
    await expect((await run("setTimeout(() => say({ id, error: { code: -1, message: 'denied' } }), 50)")).done).rejects.toThrow('denied')
    await expect((await run('setTimeout(() => process.exit(1), 50)')).done).rejects.toThrow('提前退出')
    await expect((await run('setTimeout(() => say({ id, result: {} }), 50)')).done).rejects.toThrow('没有留下登录信息')
    expect(JSON.parse(readFileSync(cliLoginFile(home), 'utf8'))).toEqual(LOGIN)
    expect(pending()).toEqual([])
  })

  it('tells a login that is not there from one it cannot read', async () => {
    const file = cliLoginFile(home)
    expect(existsSync(file)).toBe(false)
    expect(await readCliLogin(file)).toBe('none')
    for (const text of ['', '{"account":', '{"account":{"uid":"u"},"auth":{}}']) {
      writeFileSync(file, text)
      expect(await readCliLogin(file), text).toBe('unreadable')
    }
  })

  it('opens only the site’s own page', () => {
    expect(signInPage(JSON.stringify({ authUrl: PAGE }))).toBe(PAGE)
    expect(signInPage('{"authUrl":"https://www.workbuddy.cn.evil.test/login"}')).toBeNull()
    expect(signInPage('{"authUrl":"http://www.workbuddy.cn/login"}')).toBeNull()
  })

  it('is for the China site only, runs the CLI on the file alone, and calls as Antumi', () => {
    const signIn = adapterOf('workbuddy').accounts!.cliSignIn!
    expect(signIn.editions).toEqual(['china'])
    expect(adapterOf('codebuddy').accounts?.cliSignIn).toBeUndefined()
    expect(signIn.env('/home')).toEqual(cliLoginEnv(path.join('/home', 'workbuddy-login.json')))
    expect(signIn.env('/home')).toMatchObject({ CODEBUDDY_AUTH_TOKEN: '', CODEBUDDY_API_KEY: '', CODEBUDDY_CUSTOM_HEADERS: '' })
    expect(signIn.headers()).toEqual({ 'User-Agent': 'Antumi', 'X-Domain': 'www.workbuddy.cn' })
  })
})
