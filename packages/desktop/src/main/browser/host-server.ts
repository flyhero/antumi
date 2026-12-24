import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, WebSocket } from 'ws'
import { ZodError } from 'zod'
import {
  BrowserHostRequest,
  browserHostSchemas,
  isBrowserHostMethod,
  type BrowserHostEvent,
  type BrowserHostMethod,
  type BrowserHostParsedParams,
  type BrowserHostResult
} from '@antumi/protocol/node'
import type { HostKey } from '../../shared/backend-location'
import { HostError } from './host-error'

// Each is told which machine's core is asking.
export type HostHandlers = {
  [M in BrowserHostMethod]: (params: BrowserHostParsedParams<M>, host: HostKey) => BrowserHostResult<M> | Promise<BrowserHostResult<M>>
}

export type HostServer = {
  port: number
  // Lets a machine's core in, by a token of its own; the same one while it stays let in.
  admit(host: HostKey): string
  // Its token stops working and its sockets close.
  dismiss(host: HostKey): void
  emit(host: HostKey, event: BrowserHostEvent): void
  close(): Promise<void>
}

function givenToken(url: string | undefined): Buffer | null {
  try {
    return Buffer.from(new URL(url ?? '/', 'ws://localhost').searchParams.get('token') ?? '')
  } catch {
    return null
  }
}

function errorLine(id: number, reason: string, message: string): string {
  return JSON.stringify({ id, error: { reason, message } })
}

// Loopback only, with a token core learns from the host file or through its tunnel. The home directory
// is owner-only, but any page can open ws://127.0.0.1, so the port alone is not a boundary. A
// socket is the machine's whose token it came with, for as long as it is open.
export function startHostServer(handlers: HostHandlers): Promise<HostServer> {
  const tokens = new Map<HostKey, string>()
  const sockets = new Map<WebSocket, HostKey>()

  // Every token is compared, so the time taken does not say which one was close.
  function hostOf(url: string | undefined): HostKey | null {
    const given = givenToken(url)
    if (!given) return null
    let found: HostKey | null = null
    for (const [host, token] of tokens) {
      const expected = Buffer.from(token)
      if (given.length === expected.length && timingSafeEqual(given, expected)) found = host
    }
    return found
  }

  async function handle(text: string, host: HostKey): Promise<string | null> {
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return null
    }
    const request = BrowserHostRequest.safeParse(json)
    if (!request.success) return null
    const { id, method, params } = request.data
    if (!isBrowserHostMethod(method)) return errorLine(id, 'unknown-method', `unknown method ${method}`)
    try {
      const result = await dispatch(method, params, host)
      return JSON.stringify({ id, result })
    } catch (error) {
      if (error instanceof ZodError) return errorLine(id, 'invalid-params', error.message)
      if (error instanceof HostError) return errorLine(id, error.reason, error.message)
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[browser] ${method} failed: ${message}`)
      return errorLine(id, 'browser-failed', message)
    }
  }

  function dispatch<M extends BrowserHostMethod>(method: M, raw: unknown, host: HostKey) {
    return handlers[method](browserHostSchemas[method].params.parse(raw ?? {}), host)
  }

  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      // A full-page screenshot can be large; frames never are.
      maxPayload: 32 * 1024 * 1024,
      verifyClient: ({ req }: { req: IncomingMessage }) => hostOf(req.url) !== null
    })
    wss.on('error', reject)
    wss.on('connection', (socket, request) => {
      const host = hostOf(request.url)
      if (!host) {
        socket.close()
        return
      }
      sockets.set(socket, host)
      socket.on('message', (data) => {
        // One let go of can still send until its close is answered.
        if (!sockets.has(socket)) return
        void handle(data.toString(), host).then((reply) => {
          if (reply && socket.readyState === WebSocket.OPEN) socket.send(reply)
        })
      })
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => sockets.delete(socket))
    })
    wss.on('listening', () => {
      const address = wss.address()
      if (typeof address === 'string' || !address) {
        reject(new Error('browser host socket has no port'))
        return
      }
      const { port } = address satisfies AddressInfo
      resolve({
        port,
        admit: (host) => {
          const token = tokens.get(host) ?? randomBytes(24).toString('hex')
          tokens.set(host, token)
          return token
        },
        dismiss: (host) => {
          tokens.delete(host)
          for (const [socket, owner] of sockets) {
            if (owner !== host) continue
            sockets.delete(socket)
            socket.close()
          }
        },
        emit: (host, event) => {
          const line = JSON.stringify(event)
          for (const [socket, owner] of sockets) {
            if (owner === host && socket.readyState === WebSocket.OPEN) socket.send(line)
          }
        },
        close: () =>
          new Promise((done) => {
            tokens.clear()
            for (const socket of sockets.keys()) socket.close()
            wss.close(() => done())
          })
      })
    })
  })
}
