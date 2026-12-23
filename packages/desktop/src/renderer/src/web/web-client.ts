import type { RpcTarget } from '@antumi/protocol'

// What the page needs to know of where it runs that only a browser has to answer: the desktop reaches
// the same things through Electron's own schemes. Carried as window.antumi.web (web/bridge.ts).
export type NotificationAccess = 'granted' | 'denied' | 'undecided' | 'unsupported'

export type WebClient = {
  // Core's features that need the desktop, or that a browser may not use: this page treats core as
  // not having them.
  lacks: ReadonlySet<string>
  deviceId(): string | null
  rpcTarget(token: string): RpcTarget
  // Where a picture on the backend's disk is read from.
  fileUrl(encodedPath: string): string
  // Where a preview registered under this id is served.
  frameUrl(id: string): string | null
  // Whether an address is one of the gateway's sandboxed pages.
  isFrameUrl(url: string): boolean
  notificationAccess(): NotificationAccess
  allowNotifications(): Promise<NotificationAccess>
  // Forgets this browser's sign-in and shows the sign-in page.
  signedOut(): void
}
