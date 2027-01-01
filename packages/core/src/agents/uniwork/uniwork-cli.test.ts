import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectUniwork, uniworkExe, uniworkRoot } from './uniwork-cli'

describe('UniWork runtime location', () => {
  const roots: string[] = []
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

  function machine(exe = true): { appData: string; install: string } {
    const base = mkdtempSync(path.join(os.tmpdir(), 'antumi-uniwork-'))
    roots.push(base)
    const appData = path.join(base, 'appdata')
    const install = path.join(base, 'install')
    mkdirSync(path.join(appData, 'uniwork', 'bin'), { recursive: true })
    mkdirSync(path.join(install, 'resources', 'agent-payload', 'bin'), { recursive: true })
    writeFileSync(path.join(appData, 'uniwork', 'bin', 'skills-cli.ps1'), `$cliElectron = '${install}\\UniWork.exe'\n`)
    if (exe) writeFileSync(path.join(install, 'resources', 'agent-payload', 'bin', 'hermes.exe'), '')
    return { appData, install }
  }

  // UniWork is a Windows app: these paths are win32 paths, so they only mean something there.
  it.skipIf(process.platform !== 'win32')('reads UniWork\'s install folder from its desktop skills CLI script and finds its Hermes runtime there', () => {
    const temp = machine()
    const env = { APPDATA: temp.appData }
    expect(uniworkRoot(env)).toBe(temp.install)
    expect(uniworkExe(env, 'win32')).toBe(path.join(temp.install, 'resources', 'agent-payload', 'bin', 'hermes.exe'))
    // UniWork is a Windows app; no other platform claims it.
    expect(uniworkExe(env, 'linux')).toBeNull()
  })

  it.skipIf(process.platform !== 'win32')('is missing when the script is absent, names no install, or the runtime is not there', () => {
    expect(uniworkRoot({ APPDATA: path.join(os.tmpdir(), 'antumi-uniwork-none') })).toBeNull()
    expect(uniworkRoot({})).toBeNull()
    expect(uniworkExe({ APPDATA: machine(false).appData }, 'win32')).toBeNull()
  })

  it('reports the runtime missing on another platform, or on a PATH without UniWork\'s hermes', async () => {
    await expect(detectUniwork('', 'linux')).resolves.toEqual({ status: 'missing', version: null, path: null, signedIn: null })
    await expect(detectUniwork('', 'win32')).resolves.toEqual({ status: 'missing', version: null, path: null, signedIn: null })
  })
})
