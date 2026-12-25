import { describe, expect, it } from 'vitest'
import { askProjectTrust, useProjectTrust } from './project-trust'
import { TEST_HOST } from './test-host'

const info = (path: string) => ({ path, config: { setup: 'pnpm install' }, hash: 'h', trusted: false })

describe('askProjectTrust', () => {
  it('resolves with the answer and closes the question', async () => {
    const answer = askProjectTrust(TEST_HOST, info('/code/app'))
    expect(useProjectTrust.of(TEST_HOST).getState().asking?.info.path).toBe('/code/app')
    useProjectTrust.of(TEST_HOST).getState().asking?.answer(true)
    expect(await answer).toBe(true)
    expect(useProjectTrust.of(TEST_HOST).getState().asking).toBeNull()
  })

  it('declines a question still open when another comes', async () => {
    const first = askProjectTrust(TEST_HOST, info('/code/app'))
    const second = askProjectTrust(TEST_HOST, info('/code/web'))
    expect(await first).toBe(false)
    expect(useProjectTrust.of(TEST_HOST).getState().asking?.info.path).toBe('/code/web')
    useProjectTrust.of(TEST_HOST).getState().asking?.answer(false)
    expect(await second).toBe(false)
  })
})
