import { describe, expect, it } from 'vitest'
import { macSigning } from './mac-sign.mjs'

const fingerprint = '0123456789ABCDEF0123456789ABCDEF01234567'
const fixed = { ANTUMI_MAC_SIGN_IDENTITY: fingerprint, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }

describe('macOS packaging identity', () => {
  it('keeps ad-hoc signing for a build with no release key', () => {
    expect(macSigning({})).toEqual({ sign: ['--sign', '-'], verify: [] })
  })

  it('signs with a pinned certificate and verifies the same leaf', () => {
    const { sign, verify } = macSigning({ ...fixed, ANTUMI_MAC_KEYCHAIN: '/a path/ci.keychain-db' })
    expect(sign).toEqual(['--sign', fingerprint, '--timestamp=none', '--keychain', '/a path/ci.keychain-db'])
    expect(verify).toEqual([`-R=certificate leaf = H"${fingerprint}"`])
    expect(macSigning(fixed).sign).not.toContain('--keychain')
  })

  it('does not silently fall back, match by name or let electron-builder replace the identity', () => {
    for (const env of [
      { ANTUMI_MAC_KEYCHAIN: '/ci.keychain-db' },
      { ...fixed, ANTUMI_MAC_SIGN_IDENTITY: 'Antumi' },
      { ...fixed, ANTUMI_MAC_SIGN_IDENTITY: '-' },
      { ...fixed, CSC_IDENTITY_AUTO_DISCOVERY: 'true' },
      { ...fixed, CSC_LINK: '/other.p12' },
      { ...fixed, CSC_NAME: 'Developer ID Application' }
    ]) expect(() => macSigning(env)).toThrow()
  })
})
