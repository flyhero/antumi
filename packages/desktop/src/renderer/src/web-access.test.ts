import { describe, expect, it } from 'vitest'
import { linkUsed, readOrigins, signInLinks, tunnelCommand } from './web-access'

it('lists a link for this machine and one for each external address', () => {
  const status = { port: 7840, origins: ['https://antumi.example.com'] }
  expect(signInLinks(status, 'c0de', false)).toEqual([
    { address: 'http://localhost:7840', url: 'http://localhost:7840/#sign-in=c0de', tunnel: false },
    { address: 'https://antumi.example.com', url: 'https://antumi.example.com/#sign-in=c0de', tunnel: false }
  ])
  expect(signInLinks(status, 'c0de', true).map((link) => link.tunnel)).toEqual([true, false])
})

it('quotes a server a shell would read otherwise', () => {
  expect(tunnelCommand(7840, 'dev@box')).toBe('ssh -N -L 7840:127.0.0.1:7840 dev@box')
  expect(tunnelCommand(7840, "a b'c")).toBe("ssh -N -L 7840:127.0.0.1:7840 'a b'\\''c'")
})

describe('readOrigins', () => {
  it('reads addresses however they are separated, each once', () => {
    expect(readOrigins('https://a.example.com/, https://b.example.com，https://a.example.com')).toEqual({ origins: ['https://a.example.com', 'https://b.example.com'], problem: null })
    expect(readOrigins('  ')).toEqual({ origins: [], problem: null })
  })

  it('names the address that will not do', () => {
    for (const address of ['http://192.168.1.2:7840', 'antumi.example.com', 'https://example.com/antumi']) expect(readOrigins(`https://a.example.com ${address}`).problem).toEqual({ kind: 'invalid', address })
    expect(readOrigins(Array.from({ length: 9 }, (_, index) => `https://a${index}.example.com`).join(' ')).problem).toEqual({ kind: 'too-many' })
  })
})

it('drops a link once a browser that was not there has signed in', () => {
  const device = { id: 'new', name: 'Chrome', signedInAt: 0, lastSeenAt: 0, online: true }
  expect(linkUsed(['old'], { devices: [{ ...device, id: 'old' }] })).toBe(false)
  expect(linkUsed(['old'], { devices: [{ ...device, id: 'old' }, device] })).toBe(true)
})
