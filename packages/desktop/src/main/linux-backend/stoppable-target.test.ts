import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ensureLinuxBackend, findLinuxBackendPlace, type LinuxBackendPlace } from './linux-backend'
import type { LinuxResult, LinuxTarget } from './linux-target'
import { HostStoppedError, untilStopped } from './stoppable-target'

const PLACE: LinuxBackendPlace = { node: '/usr/bin/node', dir: '/home/me/.antumi/backend/1', home: '/home/me', path: '/usr/bin' }
const CORE = { port: 4100, token: 't', pid: 7, protocolVersion: 18, version: '1.0.0' }

let folder: string
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'antumi-stoppable-')) })
afterEach(() => rm(folder, { recursive: true, force: true }))

// A machine where every step works, let go of while the step named runs.
async function run(at: string | null) {
  const steps: string[] = []
  const stopping = new AbortController()
  const step = (name: string, stdout = '', code = 0): LinuxResult => {
    steps.push(name)
    if (name === at) stopping.abort()
    return { code, stdout, stderr: '', timedOut: false }
  }
  const target: LinuxTarget = {
    async run(argv) {
      const text = argv.join(' ')
      if (text.includes('test -f')) return step('look', '', 1)
      if (text.includes('tar -xzf')) return step('install')
      if (text.includes('backend-control.mjs check')) return step('check', JSON.stringify({ node: 'v24', arch: 'x64', pty: true }))
      if (text.includes('backend-control.mjs prepare')) return step('prepare', JSON.stringify({ start: ['daemon', 'core'] }))
      if (text.includes('backend-control.mjs endpoint')) return step('endpoint', JSON.stringify({ endpoint: CORE }))
      return step('tidy')
    },
    spawn() { throw new Error('unused') },
    launch(name) { step(name) }
  }
  const file = join(folder, 'backend.tar.gz')
  await writeFile(file, 'archive')
  const done = ensureLinuxBackend({ target: untilStopped(target, stopping.signal), place: PLACE, version: '1.0.0', archive: { file, sha256: 'a'.repeat(64) } })
  return { steps, result: await done.catch((error: unknown) => error) }
}

it('takes every step while the host is wanted', async () => {
  const { steps, result } = await run(null)
  expect(steps).toEqual(['look', 'install', 'check', 'prepare', 'daemon', 'core', 'endpoint', 'tidy'])
  expect(result).toMatchObject({ ok: true })
})

it.each([
  ['look', ['look']],
  ['install', ['look', 'install']],
  ['check', ['look', 'install', 'check']],
  // An older backend was asked to leave by then: the one in its place is started all the same.
  ['prepare', ['look', 'install', 'check', 'prepare', 'daemon', 'core']],
  ['core', ['look', 'install', 'check', 'prepare', 'daemon', 'core']]
])('begins nothing after the step it was let go of at: %s', async (at, expected) => {
  const { steps, result } = await run(at)
  expect(steps).toEqual(expected)
  expect(result).toBeInstanceOf(HostStoppedError)
})

it('sends no Node to a machine let go of while it tried to download one', async () => {
  const stopping = new AbortController()
  const asked: string[] = []
  let fetched = 0
  const target: LinuxTarget = {
    async run(argv) {
      const text = argv.join(' ')
      const answer = (stdout: string, code = 0): LinuxResult => ({ code, stdout, stderr: '', timedOut: false })
      const mark = /'?(__ANTUMI_[0-9a-f]{16}_)/.exec(text)?.[1]
      if (mark) return answer(`${mark}/bin/bash\n${mark}path\n/usr/bin\n${mark}home\n/home/me\n${mark}end\n`)
      if (text.includes('command -v "$1"')) return answer('', 1)
      asked.push('download')
      stopping.abort()
      return answer('', 11)
    },
    spawn() { throw new Error('unused') },
    launch() {}
  }
  const found = findLinuxBackendPlace(untilStopped(target, stopping.signal), '1', { platform: 'linux-x64', stop: stopping.signal, fetchNode: async () => { fetched += 1; return Buffer.from('node') } })
  await expect(found).rejects.toBeInstanceOf(HostStoppedError)
  expect(asked).toEqual(['download'])
  expect(fetched).toBe(0)
})
