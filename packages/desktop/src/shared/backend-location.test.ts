import { describe, expect, it } from 'vitest'
import { HostKey, hostKey, hostLocation } from './backend-location'

describe('hostKey', () => {
  it('names each kind of place', () => {
    expect(hostKey({ kind: 'local' })).toBe('local')
    expect(hostKey({ kind: 'wsl', distro: 'Ubuntu-24.04' })).toBe('wsl:Ubuntu-24.04')
    expect(hostKey({ kind: 'ssh', host: 'dev@box' })).toBe('ssh:dev@box')
  })

  it('leads back to the place, and is refused where it names none', () => {
    for (const place of [{ kind: 'local' }, { kind: 'wsl', distro: 'My distro: 2' }, { kind: 'ssh', host: 'dev@[fe80::1%25en0]' }] as const) {
      expect(hostLocation(hostKey(place))).toEqual(place)
    }
    for (const key of ['', 'Local', 'local:', 'ssh:', 'ssh:-oProxyCommand=x', 'ssh:a b', 'docker:x', null, 1, {}]) {
      expect(hostLocation(key)).toBeNull()
      expect(HostKey.safeParse(key).success).toBe(false)
    }
  })

  it('stays the same when the user consents to shared storage', () => {
    expect(hostKey({ kind: 'ssh', host: 'box', allowSharedStorage: true })).toBe(hostKey({ kind: 'ssh', host: 'box' }))
  })

  it('tells a distro and a server of one name apart', () => {
    expect(hostKey({ kind: 'wsl', distro: 'dev' })).not.toBe(hostKey({ kind: 'ssh', host: 'dev' }))
    expect(hostKey({ kind: 'wsl', distro: 'local' })).not.toBe('local')
  })
})
