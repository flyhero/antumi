import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { MAX_WEBHOOK_TRIGGER_BODY } from '@antumi/protocol'

// One POST path per trigger: /t/<trigger id>. Unknown paths, and anything but POST, are turned
// away without naming which id exists.
export const TRIGGER_PATH_PREFIX = '/t/'

function firstHeader(headers: IncomingMessage['headers'], name: string): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

function hex(value: string): string {
  return value.startsWith('sha256=') ? value.slice('sha256='.length) : value
}

// The caller signs the raw body with HMAC-SHA256 and sends the hex digest, either as
// `X-Antumi-Signature` or, like GitHub, as `X-Hub-Signature-256` with a `sha256=` prefix.
export function signatureMatches(raw: Buffer, secret: string, headers: IncomingMessage['headers']): boolean {
  const given = hex(firstHeader(headers, 'x-antumi-signature') ?? firstHeader(headers, 'x-hub-signature-256') ?? '')
  if (!given) return false
  const mac = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'))
  const sent = Buffer.from(given.toLowerCase())
  return sent.length === mac.length && timingSafeEqual(sent, mac)
}

export type TriggerDelivery = { id: string; raw: Buffer; headers: IncomingMessage['headers'] }
export type TriggerRoute = (delivery: TriggerDelivery) => Promise<{ status: number; body: unknown }>

export type TriggerListener = { port: number; close(): Promise<void> }

// Loopback only: a delivery from the internet arrives through a tunnel or Tailscale the user
// points at this port. The route decides who may in; this side only reads and answers.
export function startTriggerListener(options: { port: number; route: TriggerRoute }): Promise<TriggerListener> {
  const server: Server = createServer((request, response) => {
    const refuse = (status: number, error: string) => {
      response.statusCode = status
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ ok: false, error }))
    }
    if (request.method !== 'POST') return refuse(405, 'post-only')
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith(TRIGGER_PATH_PREFIX)) return refuse(404, 'unknown-path')
    const id = url.pathname.slice(TRIGGER_PATH_PREFIX.length)
    if (!id) return refuse(404, 'unknown-path')
    const length = Number(firstHeader(request.headers, 'content-length') ?? 0)
    if (length > MAX_WEBHOOK_TRIGGER_BODY) return refuse(413, 'body-too-large')
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_WEBHOOK_TRIGGER_BODY) {
        if (!done) refuse(413, 'body-too-large')
        done = true
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('error', () => { /* A cut-off body has no answer to give. */ })
    request.on('end', () => {
      if (done) return
      done = true
      void options.route({ id, raw: Buffer.concat(chunks), headers: request.headers })
        .then(({ status, body }) => {
          response.statusCode = status
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify(body))
        })
        .catch(() => refuse(500, 'internal'))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        port: address !== null && typeof address === 'object' ? address.port : options.port,
        close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections() })
      })
    })
  })
}
