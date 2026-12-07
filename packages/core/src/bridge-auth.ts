import { createHmac, timingSafeEqual } from 'node:crypto'

// Bind the proof to this connection and computer; the shared code stays off the wire.
export function bridgeAuthProof(accessCode: string, nonce: string, id: string, secret: string, stream = ''): string {
  return createHmac('sha256', accessCode).update(JSON.stringify(['antumi-bridge', nonce, id, secret, stream])).digest('hex')
}

export function bridgeAuthMatches(proof: unknown, expected: string): boolean {
  return typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof)
    && timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(expected, 'hex'))
}
