import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { cloneGitRepo, deriveWorkPath, ensurePeerRepoReady, validateRepoDir, validateRepoUrl, validateWorkDir, validateWorkRoot } from './peer-project-clone'

const root = () => mkdtempSync(path.join(os.tmpdir(), 'antumi-peer-clone-'))

describe('Git-backed peer project declarations (FR-03/HC-02)', () => {
  it('accepts remote Git URLs and rejects local paths, credentials and option injection', () => {
    expect(validateRepoUrl('https://example.com/org/repo.git')).toBe('https://example.com/org/repo.git')
    expect(validateRepoUrl('ssh://git@host/org/repo.git')).toBe('ssh://git@host/org/repo.git')
    expect(validateRepoUrl('git@host:org/repo.git')).toBe('git@host:org/repo.git')
    expect(validateRepoUrl('file:///C:/repo')).toBe('file:///C:/repo')
    for (const bad of [
      'D:\\Work\\Repo', '/code/repo',
      'https://user:pass@example.com/org/repo.git',
      '--upload-pack=touch /tmp/pwn', '', 'https://example.com/a b.git'
    ]) {
      expect(() => validateRepoUrl(bad), bad).toThrow()
    }
  })

  it('requires an absolute working directory outside Antumi home', () => {
    const dir = root()
    try {
      const home = path.join(dir, '.antumi')
      expect(validateWorkDir(path.join(dir, 'work', 'repo'), home)).toBe(path.join(dir, 'work', 'repo'))
      for (const bad of ['relative/repo', home, path.join(home, 'worktrees'), path.parse(dir).root]) {
        expect(() => validateWorkDir(bad, home), bad).toThrow()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates the working directory and clones a real Git repository', async () => {
    const dir = root()
    try {
      const source = path.join(dir, 'source.git')
      execFileSync('git', ['init', '-q', '--bare', source])
      const target = path.join(dir, 'nested', 'work', 'repo')
      const url = pathToFileURL(source).href
      const home = path.join(dir, '.antumi')
      await ensurePeerRepoReady({ repoUrl: url, path: target }, home)
      expect(existsSync(path.join(target, '.git'))).toBe(true)
      expect(await ensurePeerRepoReady({ repoUrl: url, path: target }, home)).toBe('ready')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never overwrites a non-empty non-git working directory', async () => {
    const dir = root()
    try {
      const target = path.join(dir, 'occupied')
      mkdirSync(target, { recursive: true })
      writeFileSync(path.join(target, 'notes.txt'), 'keep me')
      await expect(ensurePeerRepoReady({ repoUrl: 'git@host:org/repo.git', path: target }, path.join(dir, '.antumi')))
        .rejects.toMatchObject({ reason: 'project-not-git' })
      expect(existsSync(path.join(target, 'notes.txt'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('authorizes a work root and derives safe relative repo directories under it', () => {
    const dir = root()
    try {
      const home = path.join(dir, '.antumi')
      const workRoot = path.join(dir, 'TeamWork')
      expect(validateWorkRoot(workRoot, home)).toBe(workRoot)
      for (const bad of ['relative/root', home, path.join(home, 'work'), path.parse(dir).root]) {
        expect(() => validateWorkRoot(bad, home), bad).toThrow()
      }
      expect(validateRepoDir('team/repo', 'https://example.com/org/other.git')).toBe('team/repo')
      expect(validateRepoDir(null, 'https://example.com/org/repo.git')).toBe('repo')
      expect(validateRepoDir(undefined, 'git@host:org/lib.git')).toBe('lib')
      expect(validateRepoDir('', 'https://example.com/org/repo.git')).toBe('repo')
      for (const bad of ['../escape', 'a/../../b', '/abs', 'C:\\Work\\Repo', '\\\\server\\share', '.git', 'a/.hidden', 'a b']) {
        expect(() => validateRepoDir(bad, 'https://example.com/org/repo.git'), bad).toThrow()
      }
      expect(deriveWorkPath(workRoot, 'team/repo')).toBe(path.join(workRoot, 'team', 'repo'))
      for (const bad of ['..', 'a/../../b']) {
        expect(() => deriveWorkPath(workRoot, bad), bad).toThrow()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses fixed git clone arguments with -- before the URL', async () => {
    const dir = root()
    try {
      const source = path.join(dir, 'src.git')
      execFileSync('git', ['init', '-q', '--bare', source])
      const target = path.join(dir, 'dst')
      await cloneGitRepo(source, target)
      expect(existsSync(path.join(target, '.git'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
