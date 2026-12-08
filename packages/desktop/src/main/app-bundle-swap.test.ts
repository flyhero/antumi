import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bundleOf, leftovers, relaunchBundle, replaceAndRelaunchBundle, swapBlocked, swapInto } from './app-bundle-swap'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForFile(path: string, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (existsSync(path)) return
    await sleep(20)
  }
  throw new Error(`timed out waiting for ${path}`)
}

describe('app bundle swap', () => {
  const dirs: string[] = []
  const children: ChildProcess[] = []
  afterEach(() => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function folder(): string {
    const dir = mkdtempSync(join(tmpdir(), 'antumi-swap-test-'))
    dirs.push(dir)
    return dir
  }

  function app(path: string, version: string): void {
    mkdirSync(join(path, 'Contents'), { recursive: true })
    writeFileSync(join(path, 'Contents', 'version'), version)
  }

  function spawnSleeper(): ChildProcess {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10_000)'], { stdio: 'ignore' })
    children.push(child)
    return child
  }

  async function deadPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
    children.push(child)
    const pid = child.pid
    if (!pid) throw new Error('missing child pid')
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    return pid
  }

  // Records every argument NUL-delimited to a temp file and renames it into place atomically so
  // waitForFile never reads a half-written capture.
  function fakeOpen(dir: string): { script: string; output: string } {
    const script = join(dir, 'fake-open.sh')
    const output = join(dir, 'open-args.bin')
    const body = [
      '#!/bin/sh',
      `tmp=${JSON.stringify(`${output}.tmp`)}`,
      `out=${JSON.stringify(output)}`,
      ': > "$tmp"',
      'for arg in "$@"; do',
      '  printf \'%s\\0\' "$arg" >> "$tmp"',
      'done',
      'mv "$tmp" "$out"'
    ].join('\n')
    writeFileSync(script, `${body}\n`, { mode: 0o755 })
    return { script, output }
  }

  function readRecordedArgs(file: string): string[] {
    const raw = readFileSync(file, 'utf8')
    const parts = raw.split('\0')
    if (parts.at(-1) === '') parts.pop()
    return parts
  }

  it('finds the bundle the executable runs from', () => {
    expect(bundleOf('/Applications/Antumi.app/Contents/MacOS/Antumi')).toBe('/Applications/Antumi.app')
    expect(bundleOf('/usr/local/bin/electron')).toBeNull()
  })

  it('puts the new version in place and the old one aside, both found as leftovers after', async () => {
    const dir = folder()
    const bundle = join(dir, 'Antumi.app')
    const staged = join(dir, '.Antumi-update.app')
    app(bundle, 'old')
    app(staged, 'new')
    const previous = await swapInto(bundle, staged, 42)
    expect(readFileSync(join(bundle, 'Contents', 'version'), 'utf8')).toBe('new')
    expect(readFileSync(join(previous, 'Contents', 'version'), 'utf8')).toBe('old')
    expect(existsSync(staged)).toBe(false)
    expect(await leftovers(bundle)).toEqual([join(dir, '.Antumi-previous-42.app')])
  })

  it('puts the old version back when the new one cannot move in', async () => {
    const dir = folder()
    const bundle = join(dir, 'Antumi.app')
    app(bundle, 'old')
    await expect(swapInto(bundle, join(dir, '.Antumi-update.app'))).rejects.toThrow()
    expect(readFileSync(join(bundle, 'Contents', 'version'), 'utf8')).toBe('old')
  })

  it('will not replace an app run from the dmg or translocated by Gatekeeper', async () => {
    expect(await swapBlocked('/Volumes/Antumi/Antumi.app')).toBe('read-only')
    expect(await swapBlocked('/private/var/folders/x/AppTranslocation/y/d/Antumi.app')).toBe('read-only')
    expect(await swapBlocked(null)).toBe('not-a-bundle')
    const dir = folder()
    app(join(dir, 'Antumi.app'), 'old')
    expect(await swapBlocked(join(dir, 'Antumi.app'))).toBeNull()
  })

  describe('relaunchBundle', () => {
    it('rejects invalid bundle paths, pids, wait bounds, and helper paths', async () => {
      await expect(relaunchBundle('Antumi.app')).rejects.toThrow('invalid-bundle')
      await expect(relaunchBundle('-a/Antumi.app')).rejects.toThrow('invalid-bundle')
      await expect(relaunchBundle('/Applications/Antumi\0.app')).rejects.toThrow('invalid-bundle')
      await expect(relaunchBundle('/Applications/Antumi.app', { pid: 0 })).rejects.toThrow('invalid-pid')
      await expect(relaunchBundle('/Applications/Antumi.app', { pid: -5 })).rejects.toThrow('invalid-pid')
      await expect(relaunchBundle('/Applications/Antumi.app', { pid: 1.5 })).rejects.toThrow('invalid-pid')
      await expect(relaunchBundle('/Applications/Antumi.app', { timeoutMs: -1 })).rejects.toThrow('invalid-wait')
      await expect(relaunchBundle('/Applications/Antumi.app', { timeoutMs: 1.5 })).rejects.toThrow('invalid-wait')
      await expect(relaunchBundle('/Applications/Antumi.app', { pollMs: 0 })).rejects.toThrow('invalid-wait')
      await expect(relaunchBundle('/Applications/Antumi.app', { pollMs: 1.5 })).rejects.toThrow('invalid-wait')
      await expect(relaunchBundle('/Applications/Antumi.app', { openPath: '' })).rejects.toThrow('invalid-open-path')
      await expect(relaunchBundle('/Applications/Antumi.app', { openPath: '/usr/bin/open\0' })).rejects.toThrow('invalid-open-path')
      await expect(relaunchBundle('/Applications/Antumi.app', { shellPath: '' })).rejects.toThrow('invalid-shell-path')
      await expect(relaunchBundle('/Applications/Antumi.app', { shellPath: '/bin/sh\0' })).rejects.toThrow('invalid-shell-path')
    })

    it('rejects when spawning the relaunch helper fails', async () => {
      const dir = folder()
      await expect(
        relaunchBundle('/Applications/Antumi.app', { shellPath: join(dir, 'missing-sh') })
      ).rejects.toThrow()
    })

    it.skipIf(process.platform === 'win32')('waits for the target pid to exit before invoking open -n', async () => {
      const dir = folder()
      const { script, output } = fakeOpen(dir)
      const bundle = join(dir, 'Antumi.app')
      const target = spawnSleeper()
      if (!target.pid) throw new Error('missing sleeper pid')

      await relaunchBundle(bundle, { pid: target.pid, openPath: script, pollMs: 20, timeoutMs: 5000 })
      await sleep(120)
      expect(existsSync(output)).toBe(false)

      const exited = new Promise<void>((resolve) => target.once('exit', () => resolve()))
      target.kill('SIGTERM')
      await exited

      await waitForFile(output)
      expect(readRecordedArgs(output)).toEqual(['-n', bundle])
    })

    it.skipIf(process.platform === 'win32')('passes paths with spaces, quotes, dollars, and command syntax verbatim', async () => {
      const dir = folder()
      const { script, output } = fakeOpen(dir)
      const injected = join(dir, 'injected')
      const specialDir = join(dir, `dir with 'sq' "dq" $HOME \`touch ${injected}\`; touch ${injected}`)
      mkdirSync(specialDir, { recursive: true })
      const bundle = join(specialDir, 'Antumi Test.app')
      const pid = await deadPid()

      await relaunchBundle(bundle, { pid, openPath: script, pollMs: 20, timeoutMs: 5000 })
      await waitForFile(output)
      expect(readRecordedArgs(output)).toEqual(['-n', bundle])
      expect(existsSync(injected)).toBe(false)
    })

    it.skipIf(process.platform === 'win32')('exits without invoking open when the target pid does not quit before timeout', async () => {
      const dir = folder()
      const { script, output } = fakeOpen(dir)
      const bundle = join(dir, 'Antumi.app')
      const target = spawnSleeper()
      if (!target.pid) throw new Error('missing sleeper pid')

      await relaunchBundle(bundle, { pid: target.pid, openPath: script, pollMs: 20, timeoutMs: 80 })
      await sleep(220)
      expect(existsSync(output)).toBe(false)

      // Even after the target finally exits later, the helper must already have given up.
      const exited = new Promise<void>((resolve) => target.once('exit', () => resolve()))
      target.kill('SIGTERM')
      await exited
      await sleep(100)
      expect(existsSync(output)).toBe(false)
    })
  })

  describe('replaceAndRelaunchBundle', () => {
    it('stages, swaps, relaunches via LaunchServices, and quits without calling fallback', async () => {
      const calls: string[] = []
      const fallbackRelaunch = vi.fn(() => { calls.push('fallback') })
      const onFallback = vi.fn(() => { calls.push('onFallback') })
      const quit = vi.fn(() => { calls.push('quit') })

      await replaceAndRelaunchBundle('/tmp/Antumi.dmg', '/Applications/Antumi.app', '0.24.0', {
        stageFromDmg: async (dmg, bundle, version) => {
          calls.push(`stage:${dmg}:${bundle}:${version}`)
          return '/Applications/.Antumi-update.app'
        },
        swapInto: async (bundle, staged) => {
          calls.push(`swap:${bundle}:${staged}`)
          return '/Applications/.Antumi-previous-1.app'
        },
        relaunchBundle: async (bundle) => {
          calls.push(`relaunch:${bundle}`)
        },
        fallbackRelaunch,
        onFallback,
        quit
      })

      expect(calls).toEqual([
        'stage:/tmp/Antumi.dmg:/Applications/Antumi.app:0.24.0',
        'swap:/Applications/Antumi.app:/Applications/.Antumi-update.app',
        'relaunch:/Applications/Antumi.app',
        'quit'
      ])
      expect(fallbackRelaunch).not.toHaveBeenCalled()
      expect(onFallback).not.toHaveBeenCalled()
      expect(quit).toHaveBeenCalledTimes(1)
    })

    it('falls back to app.relaunch and still quits if relaunchBundle fails after swapInto', async () => {
      const calls: string[] = []
      const boom = new Error('spawn EAGAIN')
      const onFallback = vi.fn((error: unknown) => {
        expect(error).toBe(boom)
        calls.push('onFallback')
      })
      const fallbackRelaunch = vi.fn(() => { calls.push('fallback') })
      const quit = vi.fn(() => { calls.push('quit') })

      await replaceAndRelaunchBundle('/tmp/Antumi.dmg', '/Applications/Antumi.app', '0.24.0', {
        stageFromDmg: async () => {
          calls.push('stage')
          return '/Applications/.Antumi-update.app'
        },
        swapInto: async () => {
          calls.push('swap')
          return '/Applications/.Antumi-previous-1.app'
        },
        relaunchBundle: async () => {
          calls.push('relaunch')
          throw boom
        },
        onFallback,
        fallbackRelaunch,
        quit
      })

      expect(calls).toEqual(['stage', 'swap', 'relaunch', 'onFallback', 'fallback', 'quit'])
    })

    it('throws without relaunching or quitting when bundle is null, staging fails, or swap fails', async () => {
      const relaunchMock = vi.fn()
      const fallbackRelaunch = vi.fn()
      const quit = vi.fn()

      await expect(replaceAndRelaunchBundle('/tmp/Antumi.dmg', null, '0.24.0', {
        relaunchBundle: relaunchMock,
        fallbackRelaunch,
        quit
      })).rejects.toThrow('not-a-bundle')

      await expect(replaceAndRelaunchBundle('/tmp/Antumi.dmg', '/Applications/Antumi.app', '0.24.0', {
        stageFromDmg: async () => { throw new Error('wrong-version') },
        relaunchBundle: relaunchMock,
        fallbackRelaunch,
        quit
      })).rejects.toThrow('wrong-version')

      await expect(replaceAndRelaunchBundle('/tmp/Antumi.dmg', '/Applications/Antumi.app', '0.24.0', {
        stageFromDmg: async () => '/Applications/.Antumi-update.app',
        swapInto: async () => { throw new Error('EACCES') },
        relaunchBundle: relaunchMock,
        fallbackRelaunch,
        quit
      })).rejects.toThrow('EACCES')

      expect(relaunchMock).not.toHaveBeenCalled()
      expect(fallbackRelaunch).not.toHaveBeenCalled()
      expect(quit).not.toHaveBeenCalled()
    })
  })
})
