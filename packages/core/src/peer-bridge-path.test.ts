import { describe, expect, it } from 'vitest'
import { bridgeScriptFromProbe, compareBridgeFolders, newestBridgeFolder, resolveBridgeCommand } from './peer-bridge-path'
import { Rejection } from './rejection'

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

// The probe's answer: the target's own home (an absolute path), then its archive folders. The
// parsed script must be absolute — a `~` would be single-quoted into a literal path by ssh (FR-01).
describe('bridgeScriptFromProbe', () => {
  it('joins the target home with its newest archive folder as an absolute path', () => {
    const answer = 'ANTUMI_HOME=/home/dev\n0.9.0-def\n0.10.0-abc\n'
    expect(bridgeScriptFromProbe(answer)).toBe('/home/dev/.antumi/backend/0.10.0-abc/peer-bridge.mjs')
  })

  it('ignores a login banner before the marked home line', () => {
    const answer = 'Welcome to Ubuntu\nLast login: yesterday\nANTUMI_HOME=/Users/dev/\n1.2.0-a\n'
    expect(bridgeScriptFromProbe(answer)).toBe('/Users/dev/.antumi/backend/1.2.0-a/peer-bridge.mjs')
  })

  it('returns null when the target holds no archive or the home is not absolute', () => {
    expect(bridgeScriptFromProbe('ANTUMI_HOME=/home/dev\n')).toBeNull()
    expect(bridgeScriptFromProbe('ANTUMI_HOME=relative\n1.2.0-a\n')).toBeNull()
    expect(bridgeScriptFromProbe('')).toBeNull()
  })
})

// The bridge path resolution (design-T9b §5.2): the newest archive folder under ~/.antumi/backend,
// or the operator's manual path when the probe found none. The probe itself runs over ssh and is
// covered by the peer-ssh shapes; here the manual fallback and the missing-archive refusal are.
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

  it('refuses a bad destination before anything else', async () => {
    await expect(resolveBridgeCommand('-oProxyCommand=x')).rejects.toMatchObject({ name: 'Rejection', reason: 'ssh-bad-destination' })
    await expect(resolveBridgeCommand('-oProxyCommand=x')).rejects.toBeInstanceOf(Rejection)
  })
})