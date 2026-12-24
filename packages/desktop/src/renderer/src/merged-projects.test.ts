import { describe, expect, it } from 'vitest'
import type { HostKey } from '../../shared/backend-location'
import { mergeProjects } from './merged-projects'

const HERE: HostKey = 'local'
const BOX: HostKey = 'ssh:dev@box'
const NAS: HostKey = 'ssh:dev@nas'
const KEY = 'github.com/acme/app'

describe('one repository on several computers', () => {
  it('is one project, this computer first', () => {
    const merged = mergeProjects([{ host: BOX, value: { '/srv/app': KEY } }, { host: HERE, value: { '/code/app': KEY } }, { host: NAS, value: { '/data/app': KEY } }])
    expect(merged.places(NAS, '/data/app')).toEqual([{ host: HERE, project: '/code/app' }, { host: BOX, project: '/srv/app' }, { host: NAS, project: '/data/app' }])
    expect(new Set([merged.id(HERE, '/code/app'), merged.id(BOX, '/srv/app'), merged.id(NAS, '/data/app')]).size).toBe(1)
  })

  it('stays apart everywhere where one computer has it twice', () => {
    const merged = mergeProjects([{ host: HERE, value: { '/code/app': KEY, '/code/app-2': KEY } }, { host: BOX, value: { '/srv/app': KEY } }])
    expect(merged.places(BOX, '/srv/app')).toEqual([{ host: BOX, project: '/srv/app' }])
    expect(merged.id(HERE, '/code/app')).not.toBe(merged.id(HERE, '/code/app-2'))
  })

  it('goes by the checkout where a computer has worktrees of it too, which stay apart', () => {
    const merged = mergeProjects([{ host: HERE, value: { '/wt/one': { worktreeOf: KEY }, '/code/app': KEY, '/wt/two': { worktreeOf: KEY } } }, { host: BOX, value: { '/srv/app': KEY } }])
    expect(merged.places(BOX, '/srv/app')).toEqual([{ host: HERE, project: '/code/app' }, { host: BOX, project: '/srv/app' }])
    expect(merged.places(HERE, '/wt/one')).toEqual([{ host: HERE, project: '/wt/one' }])
    expect(new Set([merged.id(HERE, '/code/app'), merged.id(HERE, '/wt/one'), merged.id(HERE, '/wt/two')]).size).toBe(3)
  })

  it('stays apart where one computer has two checkouts, whatever worktrees there are', () => {
    const merged = mergeProjects([{ host: HERE, value: { '/code/app': KEY, '/code/app-2': KEY, '/wt/one': { worktreeOf: KEY } } }, { host: BOX, value: { '/srv/app': KEY } }])
    expect(merged.places(BOX, '/srv/app')).toEqual([{ host: BOX, project: '/srv/app' }])
  })

  it('takes a worktree for the repository where its checkout is not listed, unless there are two', () => {
    const box = { host: BOX, value: { '/srv/app': KEY } }
    expect(mergeProjects([{ host: HERE, value: { '/wt/one': { worktreeOf: KEY } } }, box]).places(BOX, '/srv/app')).toHaveLength(2)
    expect(mergeProjects([{ host: HERE, value: { '/wt/one': { worktreeOf: KEY }, '/wt/two': { worktreeOf: KEY } } }, box]).places(BOX, '/srv/app')).toHaveLength(1)
  })

  it('never goes by what has no key, at the same path or not', () => {
    const merged = mergeProjects([{ host: HERE, value: { '/code/app': null } }, { host: BOX, value: { '/code/app': null } }])
    expect(merged.places(HERE, '/code/app')).toEqual([{ host: HERE, project: '/code/app' }])
    expect(merged.id(HERE, '/code/app')).not.toBe(merged.id(BOX, '/code/app'))
  })

  it('leaves out what a computer that cannot say has', () => {
    const merged = mergeProjects([{ host: HERE, value: { '/code/app': KEY } }, { host: BOX, value: {} }])
    expect(merged.places(HERE, '/code/app')).toEqual([{ host: HERE, project: '/code/app' }])
  })
})
