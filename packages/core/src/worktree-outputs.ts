import { createHash } from 'node:crypto'
import { createReadStream, type BigIntStats } from 'node:fs'
import { lstat, opendir, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { PROJECT_CONFIG_FILE } from '@antumi/protocol'
import { directoryIdentity } from './directory-identity'
import { within } from './delegation-scope'
import { gitBytesOrNull } from './git-changes'
import { copyResolver } from './worktree-setup'
import { readProjectConfig } from './project-config'
import { Rejection } from './rejection'

const OUTPUTS = new Set(['node_modules', 'vendor', 'dist', 'out', 'build', 'target', 'obj', '.next', '.nuxt', 'coverage'])
const stamp = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.ctimeNs}:${s.mtimeNs}:${s.nlink}:${s.size}:${s.mode}`

type Member = { file: string; identity: string; source: string; digest?: string }
export type Output = { path: string; source: string; files: number; fingerprint: string; members: Member[] }

async function digest(file: string, info: BigIntStats): Promise<string> {
  if (!info.isFile() || !info.ino) throw new Rejection('worktree-unsafe', file)
  const hash = createHash('sha256')
  let bytes = 0n
  for await (const chunk of createReadStream(file)) {
    bytes += BigInt(chunk.length)
    if (bytes > info.size) throw new Rejection('worktree-unsafe', file)
    hash.update(chunk)
  }
  if (bytes !== info.size || stamp(await lstat(file, { bigint: true })) !== stamp(info)) throw new Rejection('worktree-unsafe', file)
  return hash.digest('hex')
}

// Only an ignored directory named by Git, backed by the project's setup
// copy list and a separate, byte-identical source, can get a confirmation.
export async function inspectOutput(dir: string, repo: string, relative: string, budget: { left: number; bytes?: number }): Promise<Output> {
  const parts = relative.split('/')
  const name = parts.pop()
  if (name !== '' || !OUTPUTS.has(parts.at(-1) ?? '') || parts.some((part) => !part || part === '.' || part === '..' ||
      part.toLowerCase() === '.git' || /[\\:\x00-\x1f\ufffd]/.test(part))) throw new Rejection('output-unknown', relative)
  const root = path.join(dir, ...parts)
  const source = path.join(repo, ...parts)
  if (!await directoryIdentity(repo) || within(dir, source) || within(source, dir) ||
      !await directoryIdentity(root) || !await directoryIdentity(source)) throw new Rejection('output-unknown', relative)
  const config = path.join(repo, '.antumi')
  if (!await directoryIdentity(config) || !(await lstat(path.join(config, PROJECT_CONFIG_FILE)).catch(() => null))?.isFile()) {
    throw new Rejection('output-unknown', relative)
  }
  const setup = await readProjectConfig(repo)
  const resolve = await copyResolver(repo, dir)
  let matched = false
  for (const item of setup?.topLevel === repo ? setup.config.copy ?? [] : []) {
    if (path.resolve(repo, item) !== source || path.resolve(dir, item) !== root) continue
    const copy = await resolve(item)
    if (copy?.from === source && copy.to === root && !(copy.worktrees && within(source, copy.worktrees))) {
      matched = true
      break
    }
  }
  if (!matched) throw new Rejection('output-unknown', root)
  const tracked = await gitBytesOrNull(dir, ['--literal-pathspecs', 'ls-files', '-z', '--', relative], 4096)
  if (!tracked || tracked.length) throw new Rejection('worktree-unsafe', relative)
  const device = (await lstat(dir, { bigint: true })).dev
  const members: Member[] = []
  let files = 0
  const visit = async (file: string, original: string, depth: number): Promise<void> => {
    if (--budget.left < 0 || depth > 60) throw new Rejection('output-limit', file)
    const a = await lstat(file, { bigint: true })
    const b = await lstat(original, { bigint: true }).catch(() => null)
    if (!b || a.dev !== device || !a.ino || !b.ino || a.isSymbolicLink() || b.isSymbolicLink() ||
        (a.ino === b.ino && a.dev === b.dev)) throw new Rejection('output-unknown', file)
    if (a.isDirectory() && b.isDirectory()) {
      const identity = await directoryIdentity(file)
      const from = await directoryIdentity(original)
      if (!identity || !from) throw new Rejection('worktree-unsafe', file)
      for await (const entry of await opendir(file)) {
        if (entry.name.toLowerCase() === '.git') throw new Rejection('worktree-nested', file)
        await visit(path.join(file, entry.name), path.join(original, entry.name), depth + 1)
      }
      members.push({ file, identity, source: from })
    } else {
      if (a.size !== b.size || a.mode !== b.mode || !a.isFile() || !b.isFile() || a.nlink !== 1n) throw new Rejection('output-unknown', file)
      budget.bytes = (budget.bytes ?? 2 ** 31) - Number(a.size)
      if (budget.bytes < 0) throw new Rejection('output-limit', file)
      const hash = await digest(file, a)
      if (hash !== await digest(original, b)) throw new Rejection('output-unknown', file)
      files++
      members.push({ file, identity: stamp(a), source: stamp(b), digest: hash })
    }
  }
  await visit(root, source, 0)
  if (!files) throw new Rejection('output-unknown', root)
  const fingerprint = createHash('sha256')
  for (const member of members) fingerprint.update(JSON.stringify(member))
  return { path: root, source, files, fingerprint: fingerprint.digest('hex'), members }
}

// Use only the entries re-read for this execution. A new file stays put,
// and rmdir refuses to remove its parent.
export async function removeOutput(output: Output, verify: () => void): Promise<void> {
  const directories = new Map(output.members.filter((m) => !m.digest).map((m) => [m.file, m]))
  for (const member of output.members) {
    const { file, identity } = member
    const original = path.join(output.source, path.relative(output.path, file))
    if (member.digest) {
      const parent = directories.get(path.dirname(file))
      if (!parent || await directoryIdentity(path.dirname(original)) !== parent.source ||
          stamp(await lstat(original, { bigint: true })) !== member.source ||
          await directoryIdentity(path.dirname(file)) !== parent.identity ||
          stamp(await lstat(file, { bigint: true })) !== identity) throw new Rejection('worktree-unsafe', file)
      verify()
      await unlink(file)
    } else {
      if (await directoryIdentity(file) !== identity) throw new Rejection('worktree-unsafe', file)
      verify()
      await rmdir(file)
    }
  }
}
