import { describe, expect, it } from 'vitest'
import { resolveBridgeCommand } from './peer-bridge-path'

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
    await expect(resolveBridgeCommand('-oProxyCommand=x')).rejects.toThrow(/ssh-bad-destination|destination/)
  })
})