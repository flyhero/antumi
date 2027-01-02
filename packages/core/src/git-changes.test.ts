import { afterEach, describe, expect, it, vi } from 'vitest'

const running: Array<() => void> = []
let peak = 0
vi.mock('./hidden-exec', () => ({
  execFileAsync: (_file: string, args: string[]) => new Promise((resolve) => {
    const stdout = args.includes('--version') ? 'git version 2.45.1' : 'out'
    running.push(() => resolve({ stdout, stderr: '' }))
    peak = Math.max(peak, running.length)
  })
}))

const { git } = await import('./git-changes')

describe('git reads', () => {
  afterEach(() => { running.length = 0; peak = 0 })

  it('shares six slots across project listings, pages and checkout safety reads', async () => {
    const { gitTopLevel } = await import('./workspace')
    const { gitWorktreeFields } = await import('./git-workspaces')
    const { keptLeftovers } = await import('./worktree-leftovers')
    const reads = Array.from({ length: 12 }, (_, i) => {
      const dir = `/project-${i % 3}/checkout-${i}`
      return Promise.all([gitTopLevel(dir), keptLeftovers(dir, null), gitWorktreeFields(dir), git(dir, ['status'])])
    })
    let done = false
    const results = Promise.all(reads).finally(() => { done = true })
    while (!done) {
      running.splice(0).forEach((finish) => finish())
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    expect(await results).toHaveLength(12)
    expect(peak).toBe(6)
  })

  it('runs at most six at once and starts the rest as earlier ones finish', async () => {
    const reads = Array.from({ length: 20 }, () => git('/repo', ['status']))
    await vi.waitFor(() => expect(running).toHaveLength(6))
    let finished = 0
    while (finished < 20) {
      await vi.waitFor(() => expect(running.length).toBeGreaterThan(0))
      running.shift()?.()
      finished++
    }
    expect(await Promise.all(reads)).toEqual(Array(20).fill('out'))
    expect(peak).toBe(6)
  })
})
