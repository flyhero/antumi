import { sign, type KeyObject } from 'node:crypto'
import {
  BRIDGE_CLOSE, BRIDGE_INVITATION_MAX, base64url, ed25519Verifies, fromBase64url, parsedBridgeMessage, validLabel, type BridgeRefusal
} from './bridge-protocol'

// An invitation: an issuer's word, good for a short while, that one computer may join a bridge that
// trusts the issuer. It names no key: the bridge binds it to the first computer that shows it, once.
// The bridge can only check one, and stores nothing of the issuer but its public key; making one
// takes the issuer's private key.

export type BridgeInvitationPayload = { v: 1; id: string; name: string; iat: number; exp: number }

// Seconds: clock skew allowed on `iat`, and the longest an invitation may run.
const SKEW = 300
const LONGEST = 30 * 86_400

// Part of what is signed, so nothing else an issuer signs passes for an invitation.
const PREFIX = 'antumi-invite/1\n'

export const isInvitationId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{12}$/.test(value)

export function signInvitation(payload: Omit<BridgeInvitationPayload, 'v'>, issuer: KeyObject): string {
  const encoded = base64url(Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8'))
  return `${encoded}.${base64url(sign(null, Buffer.from(`${PREFIX}${encoded}`, 'utf8'), issuer))}`
}

export type VerifiedInvitation = { issuer: string; id: string; name: string; exp: number }

// Whether `invitation` is good at `now` (ms) under one of `issuers`, those that may invite. Whether
// its id was spent is the bridge's to know. Refused as `token-invalid`, or `token-expired` when only
// the time is wrong.
export function verifyInvitation(invitation: string, issuers: string[], now: number): VerifiedInvitation | { refusal: BridgeRefusal } {
  const invalid = { refusal: BRIDGE_CLOSE.tokenInvalid }
  const parts = invitation.length <= BRIDGE_INVITATION_MAX ? invitation.split('.') : []
  const [encoded, signature] = parts
  if (parts.length !== 2 || !encoded || !/^[A-Za-z0-9_-]+$/.test(encoded) || !signature || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return invalid
  const payload = parsedBridgeMessage(fromBase64url(encoded).toString('utf8'))
  if (!payload || payload.v !== 1) return invalid
  const { id, name, iat, exp } = payload
  if (!isInvitationId(id) || !validLabel(name) || typeof iat !== 'number' || typeof exp !== 'number') return invalid
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp - iat > LONGEST) return invalid
  const issuer = issuers.find((key) => ed25519Verifies(key, `${PREFIX}${encoded}`, signature))
  if (!issuer) return invalid
  const seconds = Math.floor(now / 1000)
  if (iat - SKEW > seconds || seconds >= exp) return { refusal: BRIDGE_CLOSE.tokenExpired }
  return { issuer, id, name, exp: exp * 1000 }
}
