import { describe, expect, it } from 'vitest'
import { sshArgs, remoteCommand, validSshDestination, shellQuote, sshSpawn } from './peer-ssh'
import { Rejection } from './rejection'

function reasonOf(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (error) {
    return error instanceof Rejection ? error.reason : undefined
  }
  return undefined
}

// The core side of the SSH channel (design-T9b §5): a minimal copy of desktop's ssh-command.ts,
// kept separate because core must stay headless and may not import from desktop. Same shapes, same
// refusals — the peer bridge is started with these, so a malformed destination or a missing ssh is
// caught here before anything is spawned.
describe('peer-ssh argument shapes', () => {
  it('never prompts, never takes the user config\'s remote command, and notices a dead link', () => {
    const args = sshArgs('dev@my-box', 'node peer-bridge.mjs')
    // -T: no tty. BatchMode: no prompt. RemoteCommand=none: the user's config cannot override.
    expect(args).toContain('-T')
    expect(args).toContain('BatchMode=yes')
    expect(args).toContain('RemoteCommand=none')
    expect(args).toContain('ServerAliveInterval=15')
    expect(args).toContain('ConnectTimeout=15')
    // The destination and the command come last, after --.
    expect(args.at(-2)).toBe('dev@my-box')
    expect(args.at(-1)).toBe('node peer-bridge.mjs')
    expect(args).toContain('--')
  })

  it('hands Antumi\'s own identity to ssh ahead of everything, and none without one', () => {
    const mine = sshArgs('dev@my-box', 'node peer-bridge.mjs', '/home/me/.ssh/antumi_ed25519')
    expect(mine.slice(0, 4)).toEqual(['-i', '/home/me/.ssh/antumi_ed25519', '-o', 'IdentitiesOnly=yes'])
    // No identity, no -i: ssh searches its defaults, as peers installed before did.
    expect(sshArgs('dev@my-box', 'node peer-bridge.mjs')).not.toContain('-i')
    expect(sshArgs('dev@my-box', 'node peer-bridge.mjs', null)).not.toContain('-i')
  })

  it('refuses a destination that is an option, has whitespace, or is empty', () => {
    expect(validSshDestination('-oProxyCommand=rm')).toBe(false)
    expect(validSshDestination('dev @box')).toBe(false)
    expect(validSshDestination('')).toBe(false)
    expect(validSshDestination('dev@my-box')).toBe(true)
    expect(validSshDestination('my-box')).toBe(true)
    expect(validSshDestination('10.0.0.2')).toBe(true)
  })

  it('throws on a bad destination rather than spawning ssh with it', () => {
    expect(reasonOf(() => sshArgs('-oProxyCommand=x', 'cmd'))).toBe('ssh-bad-destination')
  })

  it('wraps the program in base64 so no login shell changes it', () => {
    const command = remoteCommand(['node', 'peer-bridge.mjs'])
    // The script is base64, decoded by sh on the host; the outer quoting is sh's own.
    expect(command).toMatch(/^\/bin\/sh -c 'eval "\$\(echo [A-Za-z0-9+/=]+ \| base64 -d\)"'$/)
    const base64 = command.match(/echo ([A-Za-z0-9+/=]+) \|/)?.[1] ?? ''
    const decoded = Buffer.from(base64, 'base64').toString('utf8')
    expect(decoded).toContain('node')
    expect(decoded).toContain('peer-bridge.mjs')
  })

  it('quotes a word for sh: literal inside single quotes, a quote escaped', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`)
    expect(shellQuote('plain')).toBe(`'plain'`)
  })

  it('refuses an empty command', () => {
    expect(() => remoteCommand([])).toThrow(/ssh-empty-command/)
  })
})

describe('peer-ssh spawn', () => {
  it('throws ssh-not-found when this machine has no ssh', () => {
    // A host with no ssh executable: the spawn must refuse rather than start a broken process.
    expect(reasonOf(() => sshSpawn({ platform: 'linux', env: {}, isFile: () => false, spawn: () => { throw new Error('should not spawn') } }, 'dev@my-box', ['node', 'x.mjs']))).toBe('ssh-not-found')
  })

  it('spawns the system ssh with the peer channel\'s arguments', () => {
    const spawned: { file: string; args: string[] }[] = []
    const child = sshSpawn(
      {
        platform: 'linux',
        env: {},
        isFile: (file) => file === '/usr/bin/ssh',
        spawn: (file, args) => {
          spawned.push({ file, args })
          return { stdin: null, stdout: null, stderr: null, kill: () => {}, on: () => {} } as never
        }
      },
      'dev@my-box',
      ['node', 'peer-bridge.mjs']
    )
    expect(child).toBeDefined()
    expect(spawned[0]?.file).toBe('/usr/bin/ssh')
    expect(spawned[0]?.args).toContain('-T')
    expect(spawned[0]?.args).toContain('BatchMode=yes')
    // The command rides as base64; decode it to confirm the program is what was asked for.
    const command = spawned[0]?.args.at(-1) ?? ''
    const base64 = command.match(/echo ([A-Za-z0-9+/=]+) \|/)?.[1] ?? ''
    expect(Buffer.from(base64, 'base64').toString('utf8')).toContain('peer-bridge.mjs')
  })
})