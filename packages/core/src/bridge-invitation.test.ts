import { sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { signInvitation, verifyInvitation } from './bridge-invitation'
import { BRIDGE_CLOSE, base64url } from './bridge-protocol'
import { bridgeIdentity } from './fake-bridge-computer'

const NOW = 1_800_000_000_000
const SECONDS = NOW / 1000
const DAY = 86_400

describe('an invitation', () => {
  const issuer = bridgeIdentity()
  const fields = { id: 'Inv_ite-0123', name: 'studio', iat: SECONDS, exp: SECONDS + 7 * DAY }

  it('is good under an issuer that may invite until it runs out', () => {
    const invitation = signInvitation(fields, issuer.privateKey)
    expect(invitation.length).toBeLessThanOrEqual(600)
    expect(verifyInvitation(invitation, [bridgeIdentity().key, issuer.key], NOW)).toEqual({ issuer: issuer.key, id: 'Inv_ite-0123', name: 'studio', exp: (SECONDS + 7 * DAY) * 1000 })
    expect(verifyInvitation(signInvitation({ ...fields, iat: SECONDS + 299 }, issuer.privateKey), [issuer.key], NOW)).toMatchObject({ id: 'Inv_ite-0123' })
  })

  it('is invalid when anything but the time is wrong, and expired when only the time is', () => {
    const invitation = signInvitation(fields, issuer.privateKey)
    const invalid = { refusal: BRIDGE_CLOSE.tokenInvalid }
    expect(verifyInvitation(invitation, [], NOW)).toEqual(invalid)
    expect(verifyInvitation(invitation, [bridgeIdentity().key], NOW)).toEqual(invalid)
    for (const id of ['short', 'Inv_ite-01234', 'Inv.ite-0123', 7]) expect(verifyInvitation(signInvitation({ ...fields, id: String(id) }, issuer.privateKey), [issuer.key], NOW), String(id)).toEqual(invalid)
    expect(verifyInvitation(signInvitation({ ...fields, exp: SECONDS + 31 * DAY }, issuer.privateKey), [issuer.key], NOW)).toEqual(invalid)
    expect(verifyInvitation(signInvitation({ ...fields, name: ' padded' }, issuer.privateKey), [issuer.key], NOW)).toEqual(invalid)
    expect(verifyInvitation(signInvitation({ ...fields, name: 'n'.repeat(400) }, issuer.privateKey), [issuer.key], NOW)).toEqual(invalid)
    expect(verifyInvitation('garbled', [issuer.key], NOW)).toEqual(invalid)
    const [, signature] = invitation.split('.')
    const forged = `${base64url(Buffer.from(JSON.stringify({ v: 1, ...fields, name: 'other' })))}.${signature}`
    expect(verifyInvitation(forged, [issuer.key], NOW)).toEqual(invalid)
    const expired = { refusal: BRIDGE_CLOSE.tokenExpired }
    expect(verifyInvitation(invitation, [issuer.key], NOW + 7 * DAY * 1000)).toEqual(expired)
    expect(verifyInvitation(signInvitation({ ...fields, iat: SECONDS + 301 }, issuer.privateKey), [issuer.key], NOW)).toEqual(expired)
  })

  it('is nothing else its issuer signs', () => {
    const encoded = base64url(Buffer.from(JSON.stringify({ v: 1, ...fields })))
    const signedFor = (prefix: string) => `${encoded}.${base64url(sign(null, Buffer.from(`${prefix}${encoded}`), issuer.privateKey))}`
    expect(verifyInvitation(signedFor('antumi-invite/1\n'), [issuer.key], NOW)).toMatchObject({ id: 'Inv_ite-0123' })
    expect(verifyInvitation(signedFor('antumi-pass/1\n'), [issuer.key], NOW)).toEqual({ refusal: BRIDGE_CLOSE.tokenInvalid })
  })
})
