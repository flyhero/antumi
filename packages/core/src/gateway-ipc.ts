import { z } from 'zod'
import { MobileAccess, MobileHello } from '@antumi/protocol'

// What core and its gateway child say to each other over the IPC channel (gateway-main.ts). The
// gateway is core's own code, but its messages are parsed all the same.

export const GatewayDevice = z.object({
  id: z.string(), publicKey: z.string(), access: MobileAccess,
  // This phone leaves the computer-offline notice to the bridge when `offlinePush` says so, and
  // `offlineRelay` records that it agreed to that handoff.
  offlineAlerts: z.boolean().catch(false), offlineRecovery: z.boolean().catch(false), offlineRelay: z.boolean().catch(false)
})
export const GatewayBridgeNotify = z.object({
  id: z.string().max(100),
  name: z.string().max(100),
  url: z.string().max(500),
  recovery: z.boolean(),
  utcOffsetMinutes: z.number().int().min(-840).max(840)
})
export const GatewayPairing = z.object({ id: z.string(), psk: z.string(), expiresAt: z.number() })
export const PairingAnswer = z.union([z.object({ deviceId: z.string(), access: MobileAccess }), z.object({ rejected: z.string() })])

export const GatewayConfig = z.object({
  port: z.number().int(),
  privateKey: z.string(),
  coreUrl: z.string(),
  computerName: z.string()
})
export type GatewayConfig = z.infer<typeof GatewayConfig>

export const CoreToGateway = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), config: GatewayConfig }),
  z.object({ type: z.literal('devices'), devices: z.array(GatewayDevice) }),
  z.object({ type: z.literal('pairing'), pairing: GatewayPairing.nullable() }),
  z.object({ type: z.literal('answer'), pairingId: z.string(), answer: PairingAnswer }),
  z.object({ type: z.literal('revoke'), deviceId: z.string() }),
  z.object({ type: z.literal('hosts'), hosts: z.array(z.string()).max(16) }),
  z.object({ type: z.literal('bridge'), bridge: z.object({ address: z.string(), id: z.string(), secret: z.string() }).nullable() }),
  // What the bridge should post while this computer cannot answer, one entry per phone. `prepare`
  // asks it to validate the destinations, `commit` installs what it accepted; null withdraws every
  // one. `version` orders changes so an older answer is dropped.
  z.object({
    type: z.literal('bridgeNotify'),
    notify: z.array(GatewayBridgeNotify).nullable(),
    version: z.number().int().nonnegative().catch(0),
    phase: z.enum(['prepare', 'commit']).catch('commit')
  })
])
export type CoreToGateway = z.infer<typeof CoreToGateway>

export const GatewayNotifyStatus = z.object({
  phase: z.enum(['prepare', 'commit']),
  version: z.number().int().nonnegative(),
  accepted: z.array(z.string().max(100)).max(64),
  rejected: z.array(z.object({ id: z.string().max(100), reason: z.string().max(80) })).max(64)
})

export const GatewayToCore = z.discriminatedUnion('type', [
  z.object({ type: z.literal('listening'), port: z.number().int() }),
  z.object({ type: z.literal('failed'), reason: z.enum(['port-in-use', 'error']), message: z.string() }),
  z.object({ type: z.literal('paired'), pairingId: z.string(), publicKey: z.string(), hello: MobileHello, code: z.string() }),
  z.object({
    type: z.literal('bridge'), state: z.enum(['connecting', 'connected', 'failed']), error: z.string().nullable(),
    features: z.array(z.string().max(40)).max(16).optional(),
    notifyReason: z.enum(['no-tls', 'no-destination']).optional()
  }),
  // The bridge's answer to a prepare or commit; core finishes the handoff with it.
  GatewayNotifyStatus.extend({ type: z.literal('notifyStatus') })
])
export type GatewayToCore = z.infer<typeof GatewayToCore>
