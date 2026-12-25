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
})
