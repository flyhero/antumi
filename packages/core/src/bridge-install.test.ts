import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { MOBILE_BRIDGE_DEFAULT_PORT } from '@antumi/protocol'
import { bridgeInstallScript } from './bridge-install'
import { BRIDGE_DEFAULT_PORT } from './bridge-protocol'

describe('the bridge\'s install script', () => {
  it('has the bridge listen where phones are told it does', () => {
    expect(BRIDGE_DEFAULT_PORT).toBe(MOBILE_BRIDGE_DEFAULT_PORT)
  })

  it('carries the bundle intact, and runs it on the bridge\'s port under systemd', () => {
    const bundle = Buffer.from(`console.log(${JSON.stringify('x'.repeat(5000))})\n`)
    const script = bridgeInstallScript(bundle, 'a'.repeat(32))
    const packed = /<<'BUNDLE' \| gunzip > [^\n]+\n([\s\S]*?)\nBUNDLE\n/.exec(script)?.[1] ?? ''
    expect(packed.split('\n').every((line) => line.length <= 76)).toBe(true)
    expect(gunzipSync(Buffer.from(packed.replace(/\n/g, ''), 'base64'))).toEqual(bundle)
    expect(script).toContain('--port 7830 --data /var/lib/antumi-bridge')
    expect(script).toContain('DynamicUser=yes')
    expect(script).toContain('EnvironmentFile=/etc/antumi-bridge/access.env')
    expect(script).toMatch(/^bash <<'ANTUMI_BRIDGE'\n[\s\S]*\nANTUMI_BRIDGE\n$/)
  })

  it('encodes a custom code as data in a private service environment file', () => {
    const code = "my code ' $(touch /tmp/never-run) `id`\nsecond line"
    const script = bridgeInstallScript(Buffer.from('test'), code)
    expect(script).toContain(`ANTUMI_BRIDGE_ACCESS_CODE=${Buffer.from(code).toString('base64')}`)
    expect(script).toContain('install -m 600 /dev/null /etc/antumi-bridge/access.env')
    expect(script).not.toContain(code)
    expect(bridgeInstallScript(Buffer.from('test'), 'b'.repeat(32))).not.toEqual(script)
    expect(() => bridgeInstallScript(Buffer.from('test'), '')).toThrow()
  })
})
