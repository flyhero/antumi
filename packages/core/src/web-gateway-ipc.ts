import { z } from 'zod'
import { WebPort, WebScanOpened, WebScanState } from '@antumi/protocol'

// What core and its web gateway say to each other over the IPC channel (web-gateway-main.ts).

// A sign-in nobody used for this long ends. Both sides check: core keeps the devices, and the
// gateway answers a page before core has heard of it.
export const WEB_IDLE_MS = 30 * 24 * 60 * 60_000

export const WebGatewayDevice = z.object({
  id: z.string(),
  // SHA-256 of its token, hex.
  tokenHash: z.string(),
  // What names its pictures' addresses (/files/<filesKey>/…), which carry no token.
  filesKey: z.string(),
  lastSeenAt: z.number()
})
export type WebGatewayDevice = z.infer<typeof WebGatewayDevice>

export const WebGatewayConfig = z.object({
  port: WebPort,
  // Listen to the local network too, for a proxy on another machine.
  lanProxy: z.boolean(),
  coreUrl: z.string(),
  // The interface files' folder.
  files: z.string(),
  // Where dropped files go (<home>/drops).
  drops: z.string(),
  origins: z.array(z.string()),
  devices: z.array(WebGatewayDevice)
})
export type WebGatewayConfig = z.infer<typeof WebGatewayConfig>

export const WebSignInAnswer = z.object({ token: z.string(), deviceId: z.string() }).nullable()
export type WebSignInAnswer = z.infer<typeof WebSignInAnswer>

export const CoreToWebGateway = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), config: WebGatewayConfig }),
  z.object({ type: z.literal('devices'), devices: z.array(WebGatewayDevice) }),
  z.object({ type: z.literal('origins'), origins: z.array(z.string()) }),
  z.object({ type: z.literal('signedIn'), requestId: z.string(), answer: WebSignInAnswer }),
  z.object({ type: z.literal('scanOpened'), requestId: z.string(), answer: WebScanOpened.nullable() }),
  z.object({ type: z.literal('scanState'), requestId: z.string(), state: WebScanState })
])
export type CoreToWebGateway = z.infer<typeof CoreToWebGateway>

export const WebGatewayToCore = z.discriminatedUnion('type', [
  z.object({ type: z.literal('listening'), port: z.number().int() }),
  z.object({ type: z.literal('failed'), reason: z.enum(['port-in-use', 'error']), message: z.string() }),
  z.object({ type: z.literal('signIn'), requestId: z.string(), code: z.string(), name: z.string() }),
  z.object({ type: z.literal('scanOpen'), requestId: z.string(), name: z.string(), origin: z.string() }),
  z.object({ type: z.literal('scanWait'), requestId: z.string(), token: z.string() })
])
export type WebGatewayToCore = z.infer<typeof WebGatewayToCore>
