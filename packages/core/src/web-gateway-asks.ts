import { randomUUID } from 'node:crypto'
import type { WebScanOpened, WebScanState } from '@antumi/protocol'
import type { CoreToWebGateway, WebGatewayToCore, WebSignInAnswer } from './web-gateway-ipc'

// What the web gateway asks core and waits for, over the IPC channel (web-gateway-ipc.ts).

export type CoreAsks = {
  // The new sign-in for a one-time code, or null.
  signIn(code: string, name: string): Promise<WebSignInAnswer>
  // A code for a phone to let this browser in by, or null where no phone could.
  openScan(name: string, origin: string): Promise<WebScanOpened | null>
  // Answered once a phone has, or after a while with 'waiting'.
  waitScan(token: string): Promise<WebScanState>
}

export function createCoreAsks(send: (message: WebGatewayToCore) => void): CoreAsks & { answered(message: CoreToWebGateway): void } {
  const signIns = new Map<string, (answer: WebSignInAnswer) => void>()
  const opens = new Map<string, (answer: WebScanOpened | null) => void>()
  const waits = new Map<string, (state: WebScanState) => void>()
  const ask = <Answer>(waiting: Map<string, (answer: Answer) => void>, message: (requestId: string) => WebGatewayToCore) => new Promise<Answer>((resolve) => {
    const requestId = randomUUID()
    waiting.set(requestId, (answer) => { waiting.delete(requestId); resolve(answer) })
    send(message(requestId))
  })
  return {
    signIn: (code, name) => ask(signIns, (requestId) => ({ type: 'signIn', requestId, code, name })),
    openScan: (name, origin) => ask(opens, (requestId) => ({ type: 'scanOpen', requestId, name, origin })),
    waitScan: (token) => ask(waits, (requestId) => ({ type: 'scanWait', requestId, token })),
    answered: (message) => {
      if (message.type === 'signedIn') signIns.get(message.requestId)?.(message.answer)
      else if (message.type === 'scanOpened') opens.get(message.requestId)?.(message.answer)
      else if (message.type === 'scanState') waits.get(message.requestId)?.(message.state)
    }
  }
}
