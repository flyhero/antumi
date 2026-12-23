import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { findProject } from './project-choice'

let root: string
beforeEach(() => { root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-project-choice-'))) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

it('finds a project by its path, a trailing separator or a symlink to it, and no other folder', async () => {
  const app = path.join(root, 'app'); mkdirSync(path.join(app, 'inner'), { recursive: true })
  const link = path.join(root, 'link'); symlinkSync(app, link, 'junction')
  const gone = path.join(root, 'gone')
  for (const named of [app, `${app}${path.sep}`, link]) expect(await findProject([gone, app], named)).toBe(app)
  for (const named of [root, path.join(app, 'inner'), path.join(root, 'missing')]) expect(await findProject([gone, app], named)).toBeUndefined()
  // One whose folder is gone is still found by the path it is held by.
  expect(await findProject([gone, app], gone)).toBe(gone)
})
