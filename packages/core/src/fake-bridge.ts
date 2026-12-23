import { WebSocket, WebSocketServer } from 'ws'
import { BRIDGE_VERSION, BRIDGE_VERSION_HEADER, parsedBridgeMessage, type BridgeControl, type BridgeRefusal } from './bridge-protocol'

// A bridge that grants nodes, or a node that takes a pass, for the tests of the computer's side. It
// lets in whoever `refuse` has nothing against, checks no signature, and carries no phones.

export class FakeBridge {
  // Each computer's hello, and each pass it showed, in the hello or later to renew it.
  readonly hellos: Record<string, unknown>[] = []
  readonly passes: unknown[] = []
  private readonly computers = new Map<string, WebSocket>()

  private constructor(private readonly server: WebSocketServer, readonly address: string, refuse: (pass: unknown) => BridgeRefusal | undefined) {
    server.on('headers', (headers) => headers.push(`${BRIDGE_VERSION_HEADER}: ${BRIDGE_VERSION}`))
    server.on('connection', (socket, request) => {
      const id = (request.url ?? '').split('/').at(-1) ?? ''
      socket.send(JSON.stringify({ type: 'challenge', nonce: 'nonce', mode: 'token', accepts: ['pass'] }))
      socket.once('message', (data) => {
        const hello = parsedBridgeMessage(data.toString()) ?? {}
        this.hellos.push(hello)
        const refusal = refuse(hello.pass)
        if (refusal) return socket.close(refusal.code, refusal.reason)
        if (hello.pass !== undefined) this.passes.push(hello.pass)
        this.computers.set(id, socket)
        socket.send(JSON.stringify({ type: 'ready' } satisfies BridgeControl))
        socket.on('message', (more) => {
          const message = parsedBridgeMessage(more.toString())
          if (message?.type === 'pass') this.passes.push(message.pass)
        })
        socket.on('close', () => this.computers.get(id) === socket && this.computers.delete(id))
      })
    })
  }

  static async start(refuse: (pass: unknown) => BridgeRefusal | undefined = () => undefined): Promise<FakeBridge> {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise((resolve) => server.once('listening', resolve))
    const address = server.address()
    return new FakeBridge(server, `127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, refuse)
  }

  online(id: string): boolean {
    return this.computers.has(id)
  }

  send(id: string, message: BridgeControl): void {
    this.computers.get(id)?.send(JSON.stringify(message))
  }

  close(id: string, { code, reason }: BridgeRefusal): void {
    this.computers.get(id)?.close(code, reason)
  }

  stop(): Promise<void> {
    for (const socket of this.server.clients) socket.terminate()
    return new Promise((resolve) => this.server.close(() => resolve()))
  }
}
