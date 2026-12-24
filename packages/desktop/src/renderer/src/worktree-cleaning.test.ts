import { describe, expect, it } from 'vitest'
import { cleanOneByOne, cleaningOf, type CleanProgress } from './worktree-cleaning'

describe('cleaning worktrees one by one', () => {
  it('cleans each path alone, saying which one is going and how each went', async () => {
    const asked: string[][] = []
    const seen: CleanProgress[] = []
    const done = await cleanOneByOne(['/a', '/b', '/c'], async (path) => {
      asked.push([path])
      if (path === '/b') return [{ path, removed: false, reason: 'worktree-dirty' }]
      if (path === '/c') return null
      return [{ path, removed: true, reason: null }]
    }, (progress) => seen.push(progress))
    expect(asked).toEqual([['/a'], ['/b'], ['/c']])
    expect(seen.map((progress) => progress.current)).toEqual(['/a', '/b', '/c', null])
    expect([...seen[1]?.removed ?? []]).toEqual(['/a'])
    expect(done).toEqual(seen.at(-1))
    expect([...done.removed]).toEqual(['/a'])
    expect([...done.failed]).toEqual([['/b', 'worktree-dirty'], ['/c', 'worktree-failed']])
    expect(done.total).toBe(3)
  })

  it('marks only picked rows as waiting while leaving unpicked rows untouched', async () => {
    const seen: CleanProgress[] = []
    const done = await cleanOneByOne(['/a', '/b', '/c'], async (path) => {
      if (path === '/b') return [{ path, removed: false, reason: 'worktree-dirty' }]
      return [{ path, removed: true, reason: null }]
    }, (progress) => seen.push(progress))

    expect(cleaningOf(undefined, '/a')).toBeUndefined()
    expect(['/a', '/b', '/c', '/unpicked'].map((path) => cleaningOf(seen[0], path))).toEqual(['current', 'waiting', 'waiting', undefined])
    expect(['/a', '/b', '/c', '/unpicked'].map((path) => cleaningOf(seen[1], path))).toEqual(['removed', 'current', 'waiting', undefined])
    expect(['/a', '/b', '/c', '/unpicked'].map((path) => cleaningOf(seen[2], path))).toEqual(['removed', undefined, 'current', undefined])
    expect(['/a', '/b', '/c', '/unpicked'].map((path) => cleaningOf(done, path))).toEqual(['removed', undefined, 'removed', undefined])
  })

  it('keeps a branch outcome distinct from successful folder removal', async () => {
    const result = await cleanOneByOne(['/a'], async (path) => [{
      path, removed: true, reason: null,
      branch: { name: 'work', deleted: false, reason: 'not-merged', base: 'release' }
    }])
    expect([...result.removed]).toEqual(['/a'])
    expect(result.failed.size).toBe(0)
    expect(result.branches?.get('/a')).toEqual({ name: 'work', deleted: false, reason: 'not-merged', base: 'release' })
  })
})
