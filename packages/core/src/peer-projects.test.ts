import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { PeerProjectStore } from './peer-projects'

const root = () => mkdtempSync(path.join(os.tmpdir(), 'antumi-peer-projects-'))

describe('peer project declarations (FR-03/HC-02)', () => {
  it('unions explicitly declared paths with recently used ones, without duplicates', async () => {
    const dir = root()
    try {
      const store = new PeerProjectStore(path.join(dir, 'peer-projects.json'))
      await store.set(['D:\\Work\\Repo', '/code/repo'])
      expect(store.declared(['/code/repo', '/code/app'])).toEqual(['/code/repo', '/code/app', 'D:\\Work\\Repo'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loads saved declarations and ignores broken files', async () => {
    const dir = root()
    try {
      const file = path.join(dir, 'peer-projects.json')
      writeFileSync(file, 'not json')
      const store = new PeerProjectStore(file)
      await store.load()
      expect(store.explicitPaths()).toEqual([])
      await store.set(['/code/declared'])
      const reopened = new PeerProjectStore(file)
      await reopened.load()
      expect(reopened.explicitPaths()).toEqual(['/code/declared'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists Git-backed declarations, migrates legacy paths and replaces a binding for the same directory', async () => {
    const dir = root()
    try {
      const file = path.join(dir, 'peer-projects.json')
      writeFileSync(file, JSON.stringify({ paths: ['/code/plain'] }))
      const store = new PeerProjectStore(file)
      await store.load()
      expect(store.explicitPaths()).toEqual(['/code/plain'])
      await store.addRepo({ repoUrl: 'git@host:org/old.git', path: 'D:\\Work\\Repo' })
      await store.addRepo({ repoUrl: 'git@host:org/new.git', path: 'D:\\work\\repo\\' })
      expect(store.declaredRepos()).toEqual([{ repoUrl: 'git@host:org/new.git', path: 'D:\\work\\repo\\' }])
      expect(store.repoFor('d:\\WORK\\REPO')?.repoUrl).toBe('git@host:org/new.git')
      expect(store.declared([])).toContain('D:\\work\\repo\\')
      await store.set(['/code/plain', 'D:\\work\\repo\\'])
      expect(store.explicitPaths()).toEqual(['/code/plain', 'D:\\work\\repo\\'])
      await store.removeRepo('D:\\Work\\Repo')
      expect(store.declaredRepos()).toEqual([])
      expect(store.explicitPaths()).toEqual(['/code/plain'])
      const reopened = new PeerProjectStore(file)
      await reopened.load()
      expect(reopened.declaredRepos()).toEqual([])
      expect(reopened.explicitPaths()).toEqual(['/code/plain'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('persists the cross-host work root and Git URL allowlist across restarts', async () => {
    const dir = root()
    try {
      const file = path.join(dir, 'peer-projects.json')
      const store = new PeerProjectStore(file)
      await store.load()
      expect(store.workRootConfig()).toEqual({ workRoot: null, allowedRepoUrls: [] })
      expect(store.urlAllowed('git@host:org/repo.git')).toBe(true)
      await store.setWorkRoot('E:\\AI\\TeamWork', ['https://example.com/org/repo.git/', 'git@host:org/lib.git'])
      expect(store.workRootConfig()).toEqual({ workRoot: 'E:\\AI\\TeamWork', allowedRepoUrls: ['https://example.com/org/repo.git/', 'git@host:org/lib.git'] })
      expect(store.urlAllowed('https://example.com/org/repo')).toBe(true)
      expect(store.urlAllowed('https://example.com/org/other.git')).toBe(false)
      const reopened = new PeerProjectStore(file)
      await reopened.load()
      expect(reopened.workRootConfig().workRoot).toBe('E:\\AI\\TeamWork')
      expect(reopened.workRootConfig().allowedRepoUrls).toHaveLength(2)
      await reopened.setWorkRoot(null, [])
      expect(reopened.urlAllowed('https://example.com/org/other.git')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
