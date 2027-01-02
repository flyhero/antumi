import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { createLineDecoder, planLaunch } from '@antumi/protocol/node'
import { buildActiveAgentChildEnv, refreshActiveAgentProxy } from '../../agent-proxy'
import { Rejection } from '../../rejection'
import type { AccountSession, CliSignIn } from '../agent-adapter'
import { requireCodebuddy } from '../codebuddy/codebuddy-cli'

// The China site's sign-in, done and kept by the CLI itself: it opens the sign-in, renews the login and chats on it as its own client.
// WorkBuddy revoked, within minutes, a login Antumi made in the desktop app's name and handed to the CLI; docs/WORKBUDDY.md has the
// measurements. Antumi reads the login file and never writes it.

const ENDPOINT = 'https://www.workbuddy.cn'
const LOGIN_FILE = 'workbuddy-login.json'
const SIGN_IN_MS = 5 * 60_000
const START_MS = 60_000

const LoginFile = z.looseObject({
  account: z.looseObject({ uid: z.string().min(1), nickname: z.string().optional(), enterpriseId: z.string().optional() }),
  auth: z.looseObject({ accessToken: z.string().min(1), domain: z.string().optional(), expiresAt: z.number().optional(), refreshExpiresAt: z.number().optional() })
})
const Answer = z.looseObject({ id: z.number(), method: z.undefined().optional(), error: z.looseObject({ message: z.string().optional() }).optional() })
const Asked = z.looseObject({ id: z.union([z.number(), z.string()]), method: z.string() })

export const cliLoginFile = (home: string): string => path.join(home, LOGIN_FILE)

// Set even when empty: what the user's shell left would otherwise sign in, or sign requests, in place of the login. The endpoint goes
// in as the WorkBuddy app gives it: the edition alone means CodeBuddy's gateway, and outranks the CLI's settings.
export function cliLoginEnv(file: string): Record<string, string> {
  return {
    CODEBUDDY_AUTH_FILE_PATH: file,
    CODEBUDDY_AUTH_TOKEN: '',
    CODEBUDDY_API_KEY: '',
    CODEBUDDY_API_KEY_DISABLED: '1',
    CODEBUDDY_CUSTOM_HEADERS: '',
    CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
    ACC_PRODUCT_CONFIG_V3: JSON.stringify({ endpoint: ENDPOINT }),
    CODEBUDDY_IMAGE_GEN_ENABLED: 'true',
    CODEBUDDY_VIDEO_GEN_ENABLED: 'true'
  }
}

// The login the CLI keeps: 'none' where it has none, 'unreadable' for a file caught half written or in a form not known.
export async function readCliLogin(file: string): Promise<AccountSession | 'none' | 'unreadable'> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unreadable'
  }
  let parsed: z.infer<typeof LoginFile>
  try { parsed = LoginFile.parse(JSON.parse(raw)) } catch { return 'unreadable' }
  const { account, auth } = parsed
  // The refresh token stays the CLI's: spent here, it would sign the CLI out.
  return { access: auth.accessToken, refresh: '', expires: auth.expiresAt ?? 0, refreshExpiresAt: auth.refreshExpiresAt ?? 0, domain: auth.domain ?? '', uid: account.uid, enterpriseId: account.enterpriseId ?? '', name: account.nickname || null }
}

function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
    return
  }
  child.kill('SIGTERM')
  const hard = setTimeout(() => child.kill('SIGKILL'), 2000)
  hard.unref()
  child.once('close', () => clearTimeout(hard))
}

// Signs in with the CLI over ACP: it names the page, waits for the user, and writes the login into a file of its own, put in place of
// the account's only once it holds one, so a sign-in given up leaves the login there was.
async function begin(home: string, baseEnv: Record<string, string>, run: { command?: string; args?: readonly string[] } = {}): Promise<{ url: string; done: Promise<AccountSession>; cancel(): void }> {
  await mkdir(home, { recursive: true })
  const pending = path.join(home, `.sign-in-${randomBytes(4).toString('hex')}.json`)
  const command = run.command ?? await requireCodebuddy()
  await refreshActiveAgentProxy()
  const launch = planLaunch(command, [...run.args ?? [], '--acp'], home, buildActiveAgentChildEnv('workbuddy', { ...baseEnv, ...cliLoginEnv(pending) }))
  const child = spawn(launch.file, launch.args, { cwd: home, env: launch.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  const send = (frame: Record<string, unknown>) => { if (child.stdin.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`) }
  child.stdin.on('error', () => {})

  let giveUp: (error: Error) => void = () => {}
  let named: (url: string) => void = () => {}
  const page = new Promise<string>((resolve) => { named = resolve })
  const answered = new Promise<void>((resolve, reject) => {
    giveUp = reject
    const line = (text: string) => {
      let frame: unknown
      try { frame = JSON.parse(text) } catch { return }
      const answer = Answer.safeParse(frame).data
      if (answer) {
        if (answer.error) return reject(new Error(answer.error.message || 'WorkBuddy 没有完成登录'))
        if (answer.id === 1) send({ id: 2, method: 'authenticate', params: { methodId: 'internal' } })
        else if (answer.id === 2) resolve()
        return
      }
      if (z.looseObject({ method: z.literal('_codebuddy.ai/authUrl') }).safeParse(frame).success) {
        const url = signInPage(text)
        if (url) named(url)
      }
      const asked = Asked.safeParse(frame).data
      if (asked) send({ id: asked.id, error: { code: -32601, message: 'not supported' } })
    }
    const decode = createLineDecoder(line)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', decode)
    child.once('error', reject)
    child.once('close', () => reject(new Error('登录没有完成：CodeBuddy 命令行提前退出了')))
  })
  const timer = setTimeout(() => giveUp(new Error('WorkBuddy 登录超时，请重新开始')), SIGN_IN_MS)
  const done = answered.then(async () => {
    const session = await readCliLogin(pending)
    if (typeof session === 'string') throw new Error('WorkBuddy 登录后没有留下登录信息，请重新开始')
    await rename(pending, cliLoginFile(home))
    return session
  }).finally(async () => {
    clearTimeout(timer)
    stop(child)
    await rm(pending, { force: true }).catch(() => {})
  })
  done.catch(() => {})
  send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })

  let slow: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { slow = setTimeout(() => { giveUp(new Error('timeout')); reject(new Rejection('account-sign-in-failed', 'CodeBuddy 命令行没有给出登录页，请重试')) }, START_MS) })
  try {
    const url = await Promise.race([page, late, done.then((): never => { throw new Error('WorkBuddy 没有给出登录页') })])
    return { url, done, cancel: () => giveUp(new Error('已开始新的登录')) }
  } finally {
    clearTimeout(slow)
  }
}

// Only the site's own https page is given to the user to open.
export function signInPage(text: string): string | null {
  for (const [found] of text.matchAll(/https:\/\/[^"\\\s]+/g)) {
    try {
      if (new URL(found).origin === ENDPOINT) return found
    } catch { /* not an address */ }
  }
  return null
}

export const beginCliSignIn = begin
export const workbuddyCliSignIn: CliSignIn = {
  editions: ['china'],
  begin: (home, env) => begin(home, env),
  read: (home) => readCliLogin(cliLoginFile(home)),
  forget: (home) => rm(cliLoginFile(home), { force: true }),
  env: (home) => cliLoginEnv(cliLoginFile(home)),
  // Antumi's calls with it (balance, check-in) go out as Antumi's own, not as a client of WorkBuddy's.
  headers: () => ({ 'User-Agent': 'Antumi', 'X-Domain': new URL(ENDPOINT).host })
}
