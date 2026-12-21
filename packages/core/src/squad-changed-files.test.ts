import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { squadChangedFiles } from './squad-changed-files'

describe('squadChangedFiles', () => {
  let root: string
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('lists a scope reached through a link to the checkout, as git names it by real path', async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'squad-files-')))
    const real = path.join(root, 'real')
    mkdirSync(path.join(real, 'api'), { recursive: true })
    execFileSync('git', ['init', '-q', real])
    writeFileSync(path.join(real, 'api', 'new.js'), 'x')
    writeFileSync(path.join(real, 'other.js'), 'y')
    const linked = path.join(root, 'linked')
    symlinkSync(real, linked)
    const task = { repos: [{ path: linked, worktreePath: linked, reference: false }] }
    const work = { scope: [path.join(linked, 'api')], conversationId: null }
    const listed = await squadChangedFiles(work, task, { chatPage: () => { throw new Error('not read') } })
    expect(listed.changedFiles).toEqual(['api/new.js'])
  })
})
