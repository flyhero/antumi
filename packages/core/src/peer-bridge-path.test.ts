import { describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'
import { bridgeScriptFromProbe, compareBridgeFolders, newestBridgeFolder, probeBridgeScript, resolveBridgeCommand } from './peer-bridge-path'
import { Rejection } from './rejection'
import type { PeerSshHost } from './peer-ssh'

// The newest folder is picked locally, not with the target's `sort -V`: a macOS peer has BSD sort,
// which has no `-V` (M-3). These two pure functions carry that logic so it can be tested on any host.
describe('newestBridgeFolder', () => {
  it('orders version folders by number, not lexically (0.10 after 0.9)', () => {
    expect(compareBridgeFolders('0.10.0-abc', '0.9.0-def')).toBeGreaterThan(0)
    expect(newestBridgeFolder(['0.9.0-def', '0.10.0-abc', '0.8.0-xyz'].join('\n'))).toBe('0.10.0-abc')
  })

  it('returns null for an empty listing', () => {
    expect(newestBridgeFolder('')).toBeNull()
    expect(newestBridgeFolder('\n  \n')).toBeNull()
  })

  it('ignores blank lines and surrounding whitespace', () => {
    expect(newestBridgeFolder('  1.0.0-a  \n\n  1.2.0-b\n')).toBe('1.2.0-b')
  })
})

// The probe's answer: the target's own home (an absolute path), then the archive folders that hold
// a peer-bridge.mjs, then the count of all folders. The parsed script must be absolute — a `~`
// would be single-quoted into a literal path by ssh (FR-01).
describe('bridgeScriptFromProbe', () => {
  it('joins the target home with its newest archive folder as an absolute path', () => {
    const answer = 'ANTUMI_HOME=/home/dev\n0.9.0-def\n0.10.0-abc\n'
    expect(bridgeScriptFromProbe(answer)).toEqual({
      script: '/home/dev/.antumi/backend/0.10.0-abc/peer-bridge.mjs',
      backendCount: null
    })
  })

  it('reads the folder count the probe reports at the end', () => {
    const answer = 'ANTUMI_HOME=/home/dev\n0.10.0-abc\nANTUMI_BACKENDS=2\n'
    expect(bridgeScriptFromProbe(answer)).toEqual({
      script: '/home/dev/.antumi/backend/0.10.0-abc/peer-bridge.mjs',
      backendCount: 2
    })
  })

  it('tells an outdated backend from a missing one: folders counted, none holds a script', () => {
    const answer = 'ANTUMI_HOME=/home/dev\nANTUMI_BACKENDS=1\n'
    expect(bridgeScriptFromProbe(answer)).toEqual({ script: null, backendCount: 1 })
    expect(bridgeScriptFromProbe('ANTUMI_HOME=/home/dev\nANTUMI_BACKENDS=0\n')).toEqual({ script: null, backendCount: 0 })
  })

  it('ignores a login banner before the marked home line', () => {
    const answer = 'Welcome to Ubuntu\nLast login: yesterday\nANTUMI_HOME=/Users/dev/\n1.2.0-a\n'
    expect(bridgeScriptFromProbe(answer)?.script).toBe('/Users/dev/.antumi/backend/1.2.0-a/peer-bridge.mjs')
  })

  it('returns null when the target holds no archive or the home is not absolute', () => {
    expect(bridgeScriptFromProbe('ANTUMI_HOME=/home/dev\n')?.script).toBeNull()
    expect(bridgeScriptFromProbe('ANTUMI_HOME=relative\n1.2.0-a\n')).toBeNull()
    expect(bridgeScriptFromProbe('')).toBeNull()
  })

  it('reads a Windows home the same way and joins it with backslashes', () => {
    const answer = 'ANTUMI_HOME=C:\\Users\\bs0\n0.22.0-old\n0.23.4-abc\nANTUMI_BACKENDS=2\n'
    expect(bridgeScriptFromProbe(answer)).toEqual({
      script: 'C:\\Users\\bs0\\.antumi\\backend\\0.23.4-abc\\peer-bridge.mjs',
      backendCount: 2
    })
    expect(bridgeScriptFromProbe('ANTUMI_HOME=C:\\Users\\bs0\nANTUMI_BACKENDS=0\n')?.script).toBeNull()
  })
})

// A host whose ssh answers with the probe output given and then exits zero: the probe reads
// stdout, so a fake child is three streams, a no-op kill, and handlers that include an exit. The
// argv of every run is recorded so a test can see what ssh was handed.
function probeHost(output: string): PeerSshHost & { spawnedArgs: string[][] } {
  const spawnedArgs: string[][] = []
  const host = {
    platform: 'linux',
    env: {},
    isFile: () => true,
    spawn: (_file: string, args: string[]) => {
      spawnedArgs.push(args)
      const stdout = new PassThrough()
      const handlers = new Map<string, ((...args: unknown[]) => void) | undefined>()
      const child = {
        stdin: new PassThrough(),
        stdout,
        stderr: new PassThrough(),
        kill: () => {},
        on: (event: string, handler: (...args: unknown[]) => void) => {
          handlers.set(event, handler)
          return child
        }
      }
      stdout.end(output)
      // Exit only after the probe has had its tick to read stdout, or `out` would be empty.
      setTimeout(() => handlers.get('exit')?.(0), 10)
      return child as never
    }
  }
  return Object.assign(host, { spawnedArgs }) as PeerSshHost & { spawnedArgs: string[][] }
}

// A host standing for a Windows far node: its cmd answers the POSIX probe with "not recognized",
// then PowerShell answers the Windows probe with the output given. The commands each run took are
// recorded so a test can see which probe reached the target. `posixErr` replaces the cmd answer's
// bytes — a zh-CN Windows writes GBK, which must still read as a Windows answer after decoding.
function windowsProbeHost(winOutput: string, posixErr?: Buffer): PeerSshHost & { commands: string[] } {
  const commands: string[] = []
  const host = {
    platform: 'linux',
    env: {},
    isFile: () => true,
    spawn: (_file: string, args: string[]) => {
      const command = args.at(-1) ?? ''
      commands.push(command)
      const isWindowsProbe = command.includes('EncodedCommand')
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const handlers = new Map<string, ((...args: unknown[]) => void) | undefined>()
      const child = {
        stdin: new PassThrough(),
        stdout,
        stderr,
        kill: () => {},
        on: (event: string, handler: (...args: unknown[]) => void) => {
          handlers.set(event, handler)
          return child
        }
      }
      if (isWindowsProbe) stdout.end(winOutput)
      else stderr.end(posixErr ?? Buffer.from("'printf' 不是内部或外部命令，也不是可运行的程序\n"))
      // Exit only after the probe has had its tick to read its streams.
      setTimeout(() => handlers.get('exit')?.(isWindowsProbe ? 0 : 1), 10)
      return child as never
    }
  }
  return Object.assign(host, { commands }) as PeerSshHost & { commands: string[] }
}

describe('probeBridgeScript', () => {
  it('resolves the newest folder that holds a peer-bridge.mjs', async () => {
    const script = await probeBridgeScript('dev@my-box', probeHost('ANTUMI_HOME=/home/dev\n0.9.0-def\n0.10.0-abc\nANTUMI_BACKENDS=2\n'))
    expect(script).toBe('/home/dev/.antumi/backend/0.10.0-abc/peer-bridge.mjs')
  })

  it('rides Antumi\'s own identity in the probe argv when one is given', async () => {
    const host = probeHost('ANTUMI_HOME=/home/dev\n0.10.0-abc\nANTUMI_BACKENDS=1\n')
    await probeBridgeScript('dev@my-box', host, '/home/me/.ssh/antumi_ed25519')
    expect(host.spawnedArgs[0]).toContain('-i')
    expect(host.spawnedArgs[0]).toContain('/home/me/.ssh/antumi_ed25519')
    expect(host.spawnedArgs[0]).toContain('IdentitiesOnly=yes')
  })

  it('refuses an outdated peer: backends exist but none carries a peer-bridge', async () => {
    await expect(probeBridgeScript('dev@my-box', probeHost('ANTUMI_HOME=/home/dev\nANTUMI_BACKENDS=1\n')))
      .rejects.toMatchObject({ reason: 'peer-bridge-outdated', message: expect.stringContaining('升级') })
  })

  it('leaves a target without any backend to the missing-archive refusal', async () => {
    expect(await probeBridgeScript('dev@my-box', probeHost('ANTUMI_HOME=/home/dev\nANTUMI_BACKENDS=0\n'))).toBeNull()
    expect(await probeBridgeScript('dev@my-box', probeHost('ANTUMI_HOME=/home/dev\n'))).toBeNull()
  })

  it('refuses a bad destination before anything else', async () => {
    await expect(probeBridgeScript('-oProxyCommand=x')).rejects.toMatchObject({ reason: 'ssh-bad-destination' })
  })

  it('probes a Windows target through PowerShell when its shell knew none of the POSIX words', async () => {
    const host = windowsProbeHost('ANTUMI_HOME=C:\\Users\\bs0\n0.23.4-abc\nANTUMI_BACKENDS=1\n')
    const script = await probeBridgeScript('bs0@win-box', host)
    expect(script).toBe('C:\\Users\\bs0\\.antumi\\backend\\0.23.4-abc\\peer-bridge.mjs')
    // The first run was the POSIX probe, the second the PowerShell one.
    expect(host.commands).toHaveLength(2)
    expect(host.commands[0]).toContain('/bin/sh')
    expect(host.commands[1]).toContain('EncodedCommand')
    const encoded = /EncodedCommand ([A-Za-z0-9+/=]+)/.exec(host.commands[1] ?? '')?.[1] ?? ''
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toContain('.antumi\\backend')
  })

  it('still refuses an outdated Windows peer, and a Windows target without a backend stays missing', async () => {
    await expect(probeBridgeScript('bs0@win-box', windowsProbeHost('ANTUMI_HOME=C:\\Users\\bs0\nANTUMI_BACKENDS=1\n')))
      .rejects.toMatchObject({ reason: 'peer-bridge-outdated' })
    expect(await probeBridgeScript('bs0@win-box', windowsProbeHost('ANTUMI_HOME=C:\\Users\\bs0\nANTUMI_BACKENDS=0\n'))).toBeNull()
  })

  it('reads a zh-CN cmd answer through GBK before judging it a Windows node', async () => {
    // cmd answers `/bin/sh` with the path-not-found line in its OEM codepage: the raw GBK bytes
    // carry no UTF-8 meaning, so decoding must come before the Windows-probe decision.
    const gbk = Buffer.from([0xcf, 0xb5, 0xcd, 0xb3, 0xd5, 0xd2, 0xb2, 0xbb, 0xb5, 0xbd, 0xd6, 0xb8, 0xb6, 0xa8, 0xb5, 0xc4, 0xc2, 0xb7, 0xbe, 0xb6, 0x0d, 0x0a])
    const host = windowsProbeHost('ANTUMI_HOME=C:\\Users\\bs0\n0.23.4-abc\nANTUMI_BACKENDS=1\n', gbk)
    const script = await probeBridgeScript('bs0@win-box', host)
    expect(script).toBe('C:\\Users\\bs0\\.antumi\\backend\\0.23.4-abc\\peer-bridge.mjs')
    expect(host.commands).toHaveLength(2)
  })
})

// The bridge path resolution (design-T9b §5.2): the newest archive folder under ~/.antumi/backend,
// or the operator's manual path when the probe found none. The probe itself runs over ssh and is
// covered above; here the manual fallback and the missing-archive refusal are.
describe('resolveBridgeCommand', () => {
  it('takes the manual path when one is given, without probing', async () => {
    // A manual path wins: no ssh, no probe, the operator's own full path is used as-is.
    const command = await resolveBridgeCommand('dev@my-box', '/opt/antumi/peer-bridge.mjs')
    expect(command).toEqual(['/usr/bin/env', 'node', '/opt/antumi/peer-bridge.mjs'])
  })

  it('trims the manual path', async () => {
    const command = await resolveBridgeCommand('dev@my-box', '  /opt/antumi/peer-bridge.mjs  ')
    expect(command).toEqual(['/usr/bin/env', 'node', '/opt/antumi/peer-bridge.mjs'])
  })

  it('runs a Windows manual path or a probed Windows script through node alone', async () => {
    expect(await resolveBridgeCommand('bs0@win-box', 'C:\\opt\\antumi\\peer-bridge.mjs')).toEqual(['node', 'C:\\opt\\antumi\\peer-bridge.mjs'])
    expect(await resolveBridgeCommand('bs0@win-box', null, windowsProbeHost('ANTUMI_HOME=C:\\Users\\bs0\n0.23.4-abc\nANTUMI_BACKENDS=1\n'))).toEqual(['node', 'C:\\Users\\bs0\\.antumi\\backend\\0.23.4-abc\\peer-bridge.mjs'])
  })

  it('refuses a bad destination before anything else', async () => {
    await expect(resolveBridgeCommand('-oProxyCommand=x')).rejects.toMatchObject({ name: 'Rejection', reason: 'ssh-bad-destination' })
    await expect(resolveBridgeCommand('-oProxyCommand=x')).rejects.toBeInstanceOf(Rejection)
  })
})
