import { randomUUID } from 'node:crypto'
import { readdir, mkdir, copyFile, rename, rm, lstat, realpath, rmdir, unlink, utimes, constants } from 'node:fs/promises'
import path from 'node:path'
import { linkShared } from '../../agent-account-home'
import type { AccountSupport } from '../agent-adapter'
import { antigravityBrowserEnv } from './antigravity-browser'
import { requireAntigravity } from './antigravity-runtime'
import { type AntigravityBackend, ANTIGRAVITY_STRIPPED_ENV, activeAntigravityBackend, defaultGeminiHome, agyCliCommand, ensureOAuthSettings, requireAgyCli, writePrivateJsonAtomic } from './antigravity-backend'
import { hasAnyAntigravityCredential, readAntigravityIdentity, syncAfterAntigravityLogin } from './antigravity-credentials'
import { mergeArchivedSummarySqlite, snapshotSqliteDbToTemp, syncAntigravityAccountSessions } from './antigravity-native-sync'

async function prepare(home: string): Promise<void> {
  const own = defaultGeminiHome()
  if (path.resolve(home) !== path.resolve(own)) {
    const legacyLink = path.join(home, 'antigravity')
    if ((await lstat(legacyLink).catch(() => null))?.isSymbolicLink()) {
      await (process.platform === 'win32' ? rmdir(legacyLink) : unlink(legacyLink)).catch(() => {})
    }
  }
  const names = await readdir(own).catch(() => [])
  const privateEntries = new Set(['antigravity', 'antigravity-acp', 'antigravity-cli', 'antigravity-cli-acp', 'antigravity-acp-meta.json', 'jetski-standalone-oauth-token', 'tmp'])
  const shared = names.filter(name => !privateEntries.has(name) && !name.endsWith('.lock'))
  await linkShared(home, own, shared.map(name => ({ name })))
  // Windows may refuse file symlinks; preserve global rules without replacing account files.
  if (shared.includes('GEMINI.md') && path.resolve(home) !== path.resolve(own)) {
    await copyFile(path.join(own, 'GEMINI.md'), path.join(home, 'GEMINI.md'), constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
  }
  await linkShared(path.join(home, 'antigravity-acp'), path.join(own, 'antigravity-acp'), [{ name: 'conversations', create: 'dir' }])
  await mkdir(path.join(home, 'antigravity-cli-acp'), { recursive: true, mode: 0o700 })
}

function canonicalFsPath(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isStrictSubpath(parentReal: string, childReal: string): boolean {
  const parent = canonicalFsPath(parentReal)
  const child = canonicalFsPath(childReal)
  if (parent === child) return false
  const rel = path.relative(parent, child)
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel))
}

async function isDirectory(target: string): Promise<boolean> {
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  })
  return Boolean(info && info.isDirectory() && !info.isSymbolicLink())
}

async function isOwnedSubdirectory(homeReal: string, target: string): Promise<boolean> {
  if (!await isDirectory(target)) return false
  const targetReal = await realpath(target).catch(() => null)
  return Boolean(targetReal && isStrictSubpath(homeReal, targetReal))
}

async function ensureSafeSubdirectoryChain(baseReal: string, targetDir: string): Promise<string | null> {
  const baseResolved = path.resolve(baseReal)
  const targetResolved = path.resolve(targetDir)
  const rel = path.relative(canonicalFsPath(baseResolved), canonicalFsPath(targetResolved))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  const segments = path.relative(baseResolved, targetResolved).split(path.sep).filter(Boolean)
  let current = baseResolved
  for (const seg of segments) {
    current = path.join(current, seg)
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (info) {
      if (info.isSymbolicLink() || !info.isDirectory()) return null
    } else {
      await mkdir(current, { mode: 0o700 })
    }
  }
  const targetReal = await realpath(targetResolved).catch(() => null)
  return targetReal && isStrictSubpath(baseReal, targetReal) ? targetReal : null
}

async function isNonSymlinkExistingOrMissingFile(target: string): Promise<'missing' | 'file' | 'invalid'> {
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) return 'missing'
  if (info.isSymbolicLink() || !info.isFile()) return 'invalid'
  return 'file'
}

async function preserveSqliteTimestamps(srcDb: string, dstDb: string): Promise<void> {
  const [mainStat, walStat] = await Promise.all([
    lstat(srcDb).catch(() => null),
    lstat(`${srcDb}-wal`).catch(() => null)
  ])
  if (!mainStat || mainStat.isSymbolicLink()) return
  const mtimeMs = Math.max(mainStat.mtimeMs, walStat && !walStat.isSymbolicLink() ? walStat.mtimeMs : 0)
  await utimes(dstDb, mainStat.atimeMs / 1000, mtimeMs / 1000).catch(() => {})
}

async function copyRegularFilePreservingTimestamps(src: string, dst: string, flags?: number): Promise<void> {
  const info = await lstat(src)
  if (!info.isFile() || info.isSymbolicLink()) return
  const dstStatus = await isNonSymlinkExistingOrMissingFile(dst)
  if (dstStatus === 'invalid') {
    throw new Error(`Refusing to archive file onto non-regular destination: ${dst}`)
  }
  await copyFile(src, dst, flags)
  await utimes(dst, info.atimeMs / 1000, info.mtimeMs / 1000).catch(() => {})
}

async function copyDirPreservingTimestamps(homeReal: string, dstBaseReal: string, srcDir: string, dstDir: string): Promise<void> {
  if (!await isOwnedSubdirectory(homeReal, srcDir)) return
  const safeDstReal = await ensureSafeSubdirectoryChain(dstBaseReal, dstDir)
  if (!safeDstReal) {
    throw new Error(`Refusing to archive directory into unsafe destination: ${dstDir}`)
  }
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const srcChild = path.join(srcDir, entry.name)
    const dstChild = path.join(safeDstReal, entry.name)
    if (entry.isDirectory()) {
      await copyDirPreservingTimestamps(homeReal, safeDstReal, srcChild, dstChild)
    } else if (entry.isFile()) {
      await copyRegularFilePreservingTimestamps(srcChild, dstChild)
    }
  }
}

async function archiveCompatCompanions(
  homeReal: string,
  destinationReal: string,
  sourceDir: string,
  compatDir: string,
  options: { includePrivateConversations?: boolean } = {}
): Promise<void> {
  if (!await isOwnedSubdirectory(homeReal, sourceDir)) return
  const compatReal = await ensureSafeSubdirectoryChain(destinationReal, compatDir)
  if (!compatReal) {
    throw new Error(`Refusing to archive Antigravity companion data into unsafe destination: ${compatDir}`)
  }
  const summaryFile = path.join(sourceDir, 'conversation_summaries.db')
  const hasSummary = await lstat(summaryFile).then((info) => info.isFile() && !info.isSymbolicLink(), (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  })
  if (hasSummary) {
    const targetSummary = path.join(compatReal, 'conversation_summaries.db')
    const targetState = await isNonSymlinkExistingOrMissingFile(targetSummary)
    if (targetState === 'invalid') {
      throw new Error(`Refusing to overwrite non-regular archived summary DB: ${targetSummary}`)
    }
    const tempSummary = path.join(compatReal, `conversation_summaries.${randomUUID()}.tmp`)
    try {
      await snapshotSqliteDbToTemp(summaryFile, tempSummary)
      if (targetState === 'file') {
        mergeArchivedSummarySqlite(tempSummary, targetSummary)
      } else {
        await rename(tempSummary, targetSummary)
      }
      await preserveSqliteTimestamps(summaryFile, targetSummary)
    } finally {
      await rm(tempSummary, { force: true }).catch(() => {})
    }
  }

  // Archive private non-symlinked managed-acp conversation DBs (consolidating WAL frames).
  // Always create the conversations directory marker when convDir is a private directory so archive recovery never falls back to shared managed-acp.
  if (options.includePrivateConversations) {
    const convDir = path.join(sourceDir, 'conversations')
    if (await isOwnedSubdirectory(homeReal, convDir)) {
      const targetConvReal = await ensureSafeSubdirectoryChain(compatReal, path.join(compatReal, 'conversations'))
      if (!targetConvReal) {
        throw new Error(`Refusing to archive private Antigravity conversations into unsafe destination: ${path.join(compatReal, 'conversations')}`)
      }
      const existingConvNames = new Set(await readdir(targetConvReal))
      const convEntries = await readdir(convDir, { withFileTypes: true })
      const dbs = convEntries.filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.db'))
      const convPrefix = dbs.some((entry) => existingConvNames.has(entry.name)) ? `${randomUUID()}-` : ''
      for (const entry of dbs) {
        const srcDb = path.join(convDir, entry.name)
        if (!await isOwnedSubdirectory(homeReal, path.dirname(srcDb))) continue
        const dstDb = path.join(targetConvReal, convPrefix + entry.name)
        if ((await isNonSymlinkExistingOrMissingFile(dstDb)) !== 'missing') {
          throw new Error(`Refusing to overwrite existing or unsafe archived DB: ${dstDb}`)
        }
        const tempDb = path.join(targetConvReal, `${entry.name}.${randomUUID()}.tmp`)
        try {
          await snapshotSqliteDbToTemp(srcDb, tempDb)
          await rename(tempDb, dstDb)
          await preserveSqliteTimestamps(srcDb, dstDb)
        } finally {
          await rm(tempDb, { force: true }).catch(() => {})
        }
      }
    }
  }

  const annDir = path.join(sourceDir, 'annotations')
  if (await isOwnedSubdirectory(homeReal, annDir)) {
    const annEntries = await readdir(annDir, { withFileTypes: true })
    const pbtxts = annEntries.filter((entry) => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.pbtxt'))
    if (pbtxts.length > 0) {
      const targetAnnReal = await ensureSafeSubdirectoryChain(compatReal, path.join(compatReal, 'annotations'))
      if (!targetAnnReal) {
        throw new Error(`Refusing to archive Antigravity annotations into unsafe destination: ${path.join(compatReal, 'annotations')}`)
      }
      for (const entry of pbtxts) {
        await copyRegularFilePreservingTimestamps(path.join(annDir, entry.name), path.join(targetAnnReal, entry.name))
      }
    }
  }

  const brainDir = path.join(sourceDir, 'brain')
  if (await isOwnedSubdirectory(homeReal, brainDir)) {
    const brainEntries = await readdir(brainDir, { withFileTypes: true })
    for (const entry of brainEntries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const sessionBrainDir = path.join(brainDir, entry.name)
      if (!await isOwnedSubdirectory(homeReal, sessionBrainDir)) continue
      const sysGen = path.join(sessionBrainDir, '.system_generated')
      if (!await isOwnedSubdirectory(homeReal, sysGen)) continue
      const targetSysGen = path.join(compatReal, 'brain', entry.name, '.system_generated')
      await copyDirPreservingTimestamps(homeReal, compatReal, sysGen, targetSysGen)
    }
  }
}

async function hasArchivableCompanions(homeReal: string, sourceDir: string, includePrivateConversations = false): Promise<boolean> {
  if (!await isOwnedSubdirectory(homeReal, sourceDir)) return false
  const hasSummary = await lstat(path.join(sourceDir, 'conversation_summaries.db')).then((info) => info.isFile() && !info.isSymbolicLink(), () => false)
  if (hasSummary) return true
  if (await isOwnedSubdirectory(homeReal, path.join(sourceDir, 'annotations'))) return true
  if (await isOwnedSubdirectory(homeReal, path.join(sourceDir, 'brain'))) return true
  if (includePrivateConversations && await isOwnedSubdirectory(homeReal, path.join(sourceDir, 'conversations'))) {
    return true
  }
  return false
}

async function beforeRemove(home: string): Promise<void> {
  const homeStat = await lstat(home).catch(() => null)
  if (!homeStat || !homeStat.isDirectory() || homeStat.isSymbolicLink()) return
  const own = defaultGeminiHome()
  const homeReal = await realpath(home).catch(() => path.resolve(home))
  const ownExisted = await realpath(own).catch(() => null)
  if (ownExisted && canonicalFsPath(homeReal) === canonicalFsPath(ownExisted)) return
  if (!ownExisted && canonicalFsPath(homeReal) === canonicalFsPath(own)) return

  await syncAntigravityAccountSessions(home).catch((error: unknown) => {
    console.error('[antumi-core] syncing Antigravity account sessions before removal failed', error)
  })
  const cliDir = path.join(home, 'antigravity-cli-acp')
  const managedDir = path.join(home, 'antigravity-acp')
  const source = path.join(cliDir, 'conversations')
  const ownedCliConv = (await isOwnedSubdirectory(homeReal, cliDir)) && (await isOwnedSubdirectory(homeReal, source))
  const files = ownedCliConv
    ? (await readdir(source, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })).filter(entry => entry.isFile() && !entry.isSymbolicLink())
    : []
  const [hasCliCompat, hasManagedCompat] = await Promise.all([
    hasArchivableCompanions(homeReal, cliDir, false),
    hasArchivableCompanions(homeReal, managedDir, true)
  ])
  if (files.length > 0 || hasCliCompat || hasManagedCompat) {
    await mkdir(own, { recursive: true, mode: 0o700 })
    const ownReal = await realpath(own)
    const destination = path.join(ownReal, 'antigravity-cli-acp', 'archived-conversations', path.basename(home))
    const destinationReal = await ensureSafeSubdirectoryChain(ownReal, destination)
    if (!destinationReal) {
      throw new Error(`Refusing to archive Antigravity account data into unsafe destination: ${destination}`)
    }
    const metaPath = path.join(destinationReal, '.account-meta.json')
    if ((await isNonSymlinkExistingOrMissingFile(metaPath)) === 'invalid') {
      throw new Error(`Refusing to overwrite non-regular archive metadata file: ${metaPath}`)
    }
    await writePrivateJsonAtomic(metaPath, { home: path.resolve(home) })
    if (hasCliCompat) {
      await archiveCompatCompanions(homeReal, destinationReal, cliDir, path.join(destinationReal, '.compat'))
    }
    if (hasManagedCompat) {
      await archiveCompatCompanions(homeReal, destinationReal, managedDir, path.join(destinationReal, '.compat-managed'), { includePrivateConversations: true })
    }
    if (!files.length) return
    // A fresh prefix keeps DB/WAL/metadata together without replacing an earlier archive.
    const existing = new Set(await readdir(destinationReal))
    const prefix = files.some(entry => existing.has(entry.name)) ? randomUUID() + '-' : ''
    for (const entry of files) {
      const file = path.join(source, entry.name)
      await copyRegularFilePreservingTimestamps(file, path.join(destinationReal, prefix + entry.name), constants.COPYFILE_EXCL)
    }
    // Copying exclusively also works across volumes; retain all originals on copy failure.
    for (const entry of files) await rm(path.join(source, entry.name))
  }
}

export async function antigravityAccountSignedIn(home?: string, backend?: AntigravityBackend): Promise<boolean> {
  return hasAnyAntigravityCredential(home, backend)
}

// The one-file ACP launcher starts a worker from the same executable. A browser it launched
// is NOT part of the server: never use taskkill /T. Pin each process handle before rechecking
// its image, birth time and parent, so a recycled PID cannot identify a different process.
const stopWindowsAcpWorkers = String.raw`
$ErrorActionPreference = 'Stop'
function Stop-AcpWorkers([Diagnostics.Process] $parent, [string] $image) {
  $parentId = $parent.Id
  foreach ($row in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$parentId" -Property ProcessId,ExecutablePath)) {
    if ($row.ExecutablePath -ine $image) { continue }
    $worker = $null
    try {
      $worker = [Diagnostics.Process]::GetProcessById([int]$row.ProcessId)
      $null = $worker.Handle
      if ($worker.MainModule.FileName -ine $image -or $worker.StartTime -lt $parent.StartTime) { continue }
      if (!(Get-CimInstance Win32_Process -Filter "ProcessId=$($worker.Id) AND ParentProcessId=$parentId" -Property ProcessId)) { continue }
      Stop-AcpWorkers $worker $image
      if (!$worker.HasExited) { $worker.Kill(); [void]$worker.WaitForExit(300) }
    } catch [ArgumentException] { } catch [InvalidOperationException] { }
    finally { if ($worker) { $worker.Dispose() } }
  }
}
$root = [Diagnostics.Process]::GetProcessById([int]$env:ANTUMI_ACP_LAUNCHER_PID)
try { $null = $root.Handle; Stop-AcpWorkers $root $root.MainModule.FileName } finally { $root.Dispose() }
`

// Run in a daemon-owned terminal so closing settings cannot interrupt browser authorization.
// Only initialize/authenticate are sent: no session or model request is needed to sign in.
export const antigravityLoginScript = String.raw`
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { ELECTRON_RUN_AS_NODE, ...childEnv } = process.env;
const piped = process.platform === 'win32';
const diagnostics = piped ? process.stdout : process.stderr;
// A pipe has no tty to turn \n into a new line, and the terminal panel draws exactly what it gets.
const write = text => diagnostics.write(piped ? String(text).replace(/\r?\n/g, '\r\n') : text);
const report = message => write(message + '\n');
const say = message => process.stdout.write(message + (piped ? '\r\n' : '\n'));
const child = spawn(process.argv[1], process.platform === 'linux' ? ['--uid='] : [], { env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
// Never give a browser descended from ACP a handle into the daemon-owned terminal.
child.stderr.on('data', write);
let finished = false;
let grace;
function stopOwnedServer() {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      const shell = require('node:path').join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const stopped = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', ${JSON.stringify(stopWindowsAcpWorkers)}], {
        windowsHide: true, stdio: 'ignore', timeout: 5000, env: { ...childEnv, ANTUMI_ACP_LAUNCHER_PID: String(child.pid) }
      });
      if (stopped.status !== 0) report('Could not confirm Antigravity worker cleanup.');
      child.kill('SIGKILL');
    } else {
      // A one-file launcher forwards SIGTERM to its worker; SIGKILL would orphan it.
      child.kill();
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    }
  }
  child.stderr.off('data', write);
  child.stderr.destroy();
  child.stdout.destroy();
  child.stdin.destroy();
}
function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  process.exitCode = code;
  // EOF lets the worker unwind and the launcher reap it, even when stdout is inherited.
  child.stdin.end();
  grace = setTimeout(stopOwnedServer, 2000);
  grace.unref();
}
const timer = setTimeout(() => { report('Google sign-in timed out. Please retry.'); finish(1); }, 330000);
child.on('error', (error) => { report(error.message); finish(1); });
child.on('close', (code) => {
  clearTimeout(timer);
  clearTimeout(grace);
  if (!finished) process.exitCode = code || 1;
});
child.stdin.on('error', () => finish(1));
process.on('SIGINT', () => finish(1));
process.on('SIGTERM', () => finish(1));
function send(id, method, params) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }
createInterface({ input: child.stdout }).on('line', (line) => {
  if (finished) return;
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.id !== 1 && frame.id !== 2) return;
  if (frame.error) { report(frame.error.message || 'Google sign-in failed'); finish(1); return; }
  if (!('result' in frame)) return;
  if (frame.id === 1) {
    say('Complete Google sign-in in your browser.');
    send(2, 'authenticate', { methodId: 'oauth-personal' });
  } else { say('Google sign-in complete.'); finish(0); }
});
send(1, 'initialize', { protocolVersion: 1, clientInfo: { name: 'antumi', version: '1' }, clientCapabilities: {} });
`

const antigravityLogoutScript = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const expand = (p) => p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
const canon = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const defaultHome = expand(process.argv[1]);
const home = expand(process.env.GEMINI_HOME || defaultHome);
const homeStat = fs.lstatSync(home, { throwIfNoEntry: false });
if (!homeStat || !homeStat.isDirectory() || homeStat.isSymbolicLink()) process.exit(0);
let homeReal;
try { homeReal = fs.realpathSync(home); } catch { process.exit(0); }
if (canon(home) !== canon(defaultHome)) {
  try {
    if (canon(homeReal) === canon(fs.realpathSync(defaultHome))) process.exit(0);
  } catch {}
}
for (const rel of ['antigravity-acp/acp_token.json', 'antigravity-cli-acp/antigravity-oauth-token', 'antigravity-acp-meta.json']) {
  const dir = path.dirname(rel);
  if (dir !== '.') {
    const sub = path.join(home, dir);
    const subStat = fs.lstatSync(sub, { throwIfNoEntry: false });
    if (!subStat || !subStat.isDirectory() || subStat.isSymbolicLink()) continue;
    let subReal;
    try { subReal = fs.realpathSync(sub); } catch { continue; }
    const relReal = path.relative(canon(homeReal), canon(subReal));
    if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) continue;
  }
  const target = path.join(home, rel);
  const fileStat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (fileStat && fileStat.isFile() && !fileStat.isSymbolicLink()) {
    fs.rmSync(target, { force: true });
  }
}
`

export const antigravityAccounts: AccountSupport = {
  env: (home) => ({ GEMINI_HOME: home }),
  prepare,
  beforeRemove,
  identity: async (home) => ({ email: (await readAntigravityIdentity(home)).email }),
  login: [],
  logout: [],
  authCommand: async (action, home) => {
    // The packaged core's executable is Electron. Only its inline Node helpers need this flag.
    const helperEnv: Record<string, string> = home ? { GEMINI_HOME: home } : {}
    const nodeEnv = process.versions.electron ? { ...helperEnv, ELECTRON_RUN_AS_NODE: '1' } : helperEnv
    if (action === 'logout') return {
      command: process.execPath,
      args: ['-e', antigravityLogoutScript, defaultGeminiHome()],
      env: nodeEnv
    }
    const backend = await activeAntigravityBackend()
    await ensureOAuthSettings(backend, home)
    if (backend === 'agy-cli') {
      const command = agyCliCommand(await requireAgyCli(), home, true)
      return { ...command, backend, unsetEnv: [...ANTIGRAVITY_STRIPPED_ENV], env: { ...command.env, ...antigravityBrowserEnv() } }
    }
    // The Windows GUI executable has reliable stdout/exit status over pipes, not ConPTY.
    return { backend, ...(process.platform === 'win32' ? { io: 'pipe' as const } : {}), unsetEnv: [...ANTIGRAVITY_STRIPPED_ENV], command: process.execPath, args: ['-e', antigravityLoginScript, await requireAntigravity()], env: { ...nodeEnv, PYTHONUNBUFFERED: '1', AGY_ACP_FORCE_FILE_STORAGE: '1', ...antigravityBrowserEnv() } }
  },
  afterLogin: async (home, backend) => {
    const resolved: AntigravityBackend = backend === 'agy-cli' || backend === 'managed-acp' ? backend : await activeAntigravityBackend()
    await syncAfterAntigravityLogin(home, resolved)
  }
}
