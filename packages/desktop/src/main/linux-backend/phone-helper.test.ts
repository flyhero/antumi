import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LinuxBackendPlace } from './linux-backend'
import { installPhoneHelper, PHONE_HELPER_MJS, PHONE_HELPER_SH } from './phone-helper'
import type { LinuxTarget } from './linux-target'

const place: LinuxBackendPlace = {
  node: '/usr/bin/node',
  dir: '/home/me/.antumi/backend/1.2.3-0123456789ab',
  home: '/home/me',
  path: '/usr/bin:/bin'
}

function fakeTarget(code = 0) {
  const calls: { argv: readonly string[]; input?: string | Uint8Array }[] = []
  const run = vi.fn(async (argv: readonly string[], options?: { input?: string | Uint8Array }) => {
    calls.push({ argv, input: options?.input })
    return { code, stdout: '', stderr: '', timedOut: false }
  })
  return { target: { run, spawn: vi.fn(), launch: vi.fn() } as unknown as LinuxTarget, calls }
}

describe('installPhoneHelper', () => {
  it('writes the helper and its wrapper into the user bin directory', async () => {
    const { target, calls } = fakeTarget()
    await expect(installPhoneHelper(target, place)).resolves.toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.argv).toContain('/home/me/.antumi/bin/antumi-phone.mjs')
    expect(calls[1]!.argv).toContain('/home/me/.antumi/bin/antumi-phone')
    expect(String(calls[0]!.input)).toContain('mobile.beginPairing')
    expect(String(calls[1]!.input)).toContain('exec "$node"')
    expect(PHONE_HELPER_MJS).toContain('pair-confirm')
    expect(PHONE_HELPER_SH).toContain('ERR_NO_NODE')
  })

  it('writes the wrapper only after the module was written', async () => {
    const { target, calls } = fakeTarget(1)
    await expect(installPhoneHelper(target, place)).resolves.toBe(false)
    expect(calls).toHaveLength(1)
  })
})

// The wrapper as a phone over SSH or systemd at boot runs it: no login shell, a bare PATH.
describe.skipIf(process.platform === 'win32')('the wrapper', () => {
  let root: string
  const executable = async (file: string, content: string) => {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
    await chmod(file, 0o755)
  }
  const run = async (shell: string) => {
    await executable(path.join(root, 'bin/antumi-phone'), PHONE_HELPER_SH)
    return (await promisify(execFile)(path.join(root, 'bin/antumi-phone'), ['start'], { env: { HOME: root, PATH: '/usr/bin:/bin', SHELL: shell } })).stdout.trim()
  }
  // Stands in for Node: new enough by its exit code, and says which one ran with what PATH.
  const node = (name: string) => `#!/bin/sh\n[ "$1" = -e ] && exit 0\necho "${name} $2 $PATH"\n`

  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'antumi-wrapper-')) })
  afterEach(() => rm(root, { recursive: true, force: true }))

  it('finds the Node and the PATH an interactive login shell adds, past what its rc files print', async () => {
    await executable(path.join(root, 'nvm/node'), node('nvm'))
    // As ~/.bashrc on Ubuntu, which stops at once when the shell is not interactive.
    await executable(path.join(root, 'bash'), `#!/bin/sh\necho welcome\ncase "$1" in *i*) PATH="${root}/nvm:$PATH" ;; esac\nexport PATH\nprintf 'no newline'\nexec /bin/sh -c "$2"\n`)
    expect(await run(path.join(root, 'bash'))).toBe(`nvm start ${root}/nvm:/usr/bin:/bin`)
  })

  it('falls back to the Node Antumi installed beside it', async () => {
    await executable(path.join(root, 'node/v24.1.0/node'), node('managed'))
    await executable(path.join(root, 'node-less'), '#!/bin/sh\nexit 1\n')
    const which = await promisify(execFile)('/bin/sh', ['-c', 'PATH=/usr/bin:/bin command -v node || true'])
    if (which.stdout.trim()) return
    expect(await run(path.join(root, 'node-less'))).toBe('managed start /usr/bin:/bin')
  })
})
