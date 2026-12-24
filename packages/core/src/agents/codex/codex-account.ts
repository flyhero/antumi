import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { linkShared, type SharedEntry } from '../../agent-account-home'
import { parseJson } from '../../usage-source'
import type { AccountSupport } from '../agent-adapter'

// The user's own folder, as Codex finds it without Antumi.
export function codexDefaultHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

// Every account opens the databases at this one path. Never through a file link: on Windows SQLite names
// the -wal and its locks after the link, so two paths to one database overwrite each other's pages.
function codexSqliteHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.CODEX_SQLITE_HOME || codexDefaultHome(env))
}

// The sign-in is the account's own. A database link an earlier version made stays: a Codex still running
// on it would otherwise start an empty database in its place.
const OWN = /^(auth\.json|.*\.lock|.*\.sqlite|.*-(wal|shm|journal))$/
// History, made in the user's folder first so a thread opened on any account is found on every other.
const HISTORY: readonly SharedEntry[] = [{ name: 'sessions', create: 'dir' }, { name: 'archived_sessions', create: 'dir' }, { name: 'history.jsonl', create: 'file' }]

// Everything else in the user's folder is linked: config.toml, AGENTS.md, skills.
async function prepare(home: string): Promise<void> {
  const own = codexDefaultHome()
  const names = await readdir(own).catch(() => [])
  const rest = names.filter((name) => !OWN.test(name) && !HISTORY.some((entry) => entry.name === name)).map((name) => ({ name }))
  await linkShared(home, own, [...HISTORY, ...rest])
}

const Auth = z.object({ tokens: z.object({ id_token: z.string().nullish() }).nullish() })
const Claims = z.object({ email: z.string().nullish() })

// The email its sign-in's id token names. Read only, never verified: it is a label.
export function codexEmail(auth: unknown): string | null {
  const token = Auth.safeParse(auth).data?.tokens?.id_token
  const payload = token?.split('.')[1]
  if (!payload) return null
  const claims = Claims.safeParse(parseJson(Buffer.from(payload, 'base64url').toString('utf8')))
  return claims.data?.email ?? null
}

// Whether auth.json is there and holds something else than JSON, or may not be read: a company's file
// encryption hands other programs its ciphertext. A missing or empty file is only not signed in.
export async function codexAuthUnreadable(home = codexDefaultHome()): Promise<boolean> {
  try {
    const raw = await readFile(path.join(home, 'auth.json'), 'utf8')
    const auth = parseJson(raw)
    return raw.trim() !== '' && (typeof auth !== 'object' || auth === null)
  } catch (error) {
    return !(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
  }
}

const Owner = z.object({
  OPENAI_API_KEY: z.string().min(1).nullish().catch(null),
  tokens: z.object({ id_token: z.string().nullish(), account_id: z.string().nullish() }).nullish().catch(null)
})
const Subject = z.object({ sub: z.string().nullish(), email: z.string().nullish() })

// The workspace and the person in it: members of one team share its account_id. Hashed, as a key is one too.
export async function codexSignInOwner(home = codexDefaultHome()): Promise<string | null> {
  const auth = Owner.safeParse(parseJson(await readFile(path.join(home, 'auth.json'), 'utf8').catch(() => null)))
  if (!auth.success) return null
  const { OPENAI_API_KEY: apiKey, tokens } = auth.data
  const payload = tokens?.id_token?.split('.')[1]
  const claims = payload ? Subject.safeParse(parseJson(Buffer.from(payload, 'base64url').toString('utf8'))).data : undefined
  const owner = apiKey ? ['key', apiKey] : ['chatgpt', tokens?.account_id ?? null, claims?.sub ?? claims?.email ?? null]
  if (owner.slice(1).every((part) => part === null)) return null
  return createHash('sha256').update(JSON.stringify(owner)).digest('hex')
}

async function identity(home: string | undefined): Promise<{ email: string | null }> {
  return { email: codexEmail(parseJson(await readFile(path.join(home ?? codexDefaultHome(), 'auth.json'), 'utf8').catch(() => null))) }
}

export const codexAccounts: AccountSupport = {
  env: (home) => ({ CODEX_HOME: home, CODEX_SQLITE_HOME: codexSqliteHome() }),
  prepare,
  identity,
  signInOwner: codexSignInOwner,
  signInUnreadable: codexAuthUnreadable,
  login: ['login'],
  logout: ['logout']
}
