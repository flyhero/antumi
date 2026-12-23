import { MAX_WEB_DROP_BYTES, WEB_PAGE_SUBPROTOCOL, WEB_SUBPROTOCOL, WEB_TOKEN_SUBPROTOCOL, WebDrop, WebFrame, WebScanAnswer, WebScanOpened, WebSession, WebSignedIn, type RpcTarget, type WebFrameRequest, type WebScanState } from '@antumi/protocol'

// The page's side of the web gateway's HTTP (docs/WEB.md, 接口). The sign-in lives in localStorage,
// never in a cookie: cookies ignore the port, so any page on this host would be sent it.
export const TOKEN_KEY = 'antumi.web.token'

export type SessionAnswer = { kind: 'ok'; session: WebSession } | { kind: 'signed-out' } | { kind: 'unreachable' }
export type SignInAnswer = 'signed-in' | 'refused' | 'unreachable'
export type DropAnswer = { path: string } | { problem: 'too-large' | 'failed' }
type WithoutPage<T> = T extends unknown ? Omit<T, 'pageId'> : never
export type FrameBody = WithoutPage<WebFrameRequest>

type Place = { protocol: string; host: string; origin: string }

export function socketTarget(place: Place, token: string, page: string): RpcTarget {
  return {
    url: `${place.protocol === 'https:' ? 'wss:' : 'ws:'}//${place.host}/rpc`,
    protocols: [WEB_SUBPROTOCOL, `${WEB_TOKEN_SUBPROTOCOL}${token}`, `${WEB_PAGE_SUBPROTOCOL}${page}`]
  }
}

export function isFrameUrl(place: Place, url: string): boolean {
  try {
    const parsed = new URL(url, place.origin)
    return parsed.origin === place.origin && parsed.pathname.startsWith('/frame/')
  } catch {
    return false
  }
}

export function createGatewayApi({ fetch, storage, place, page }: {
  fetch: (path: string, init?: RequestInit) => Promise<Response>
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  place: Place
  page: string
}) {
  let session: WebSession | null = null
  // Kept in memory as well: a browser may refuse to store it, and then the sign-in lasts as long as the page.
  let remembered: string | null = null
  const frames = new Map<string, string>()

  const token = (): string | null => {
    try { return storage.getItem(TOKEN_KEY) ?? remembered } catch { return remembered }
  }
  const remember = (next: string) => {
    remembered = next
    try { storage.setItem(TOKEN_KEY, next) } catch { /* Kept in memory. */ }
  }
  // Only the sign-in that was refused: another tab may have signed in again meanwhile.
  const forget = (stale: string) => {
    const current = token() === stale
    if (remembered === stale) remembered = null
    if (!current) return
    session = null
    try { storage.removeItem(TOKEN_KEY) } catch { /* It was never stored. */ }
  }
  const send = async (path: string, init: RequestInit = {}): Promise<Response | null> => {
    const held = token()
    return fetch(path, { ...init, cache: 'no-store', headers: { ...init.headers, ...(held ? { authorization: `Bearer ${held}` } : {}) } }).catch(() => null)
  }
  const json = (body: object): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  return {
    token,
    forget,
    deviceId: () => session?.deviceId ?? null,
    build: () => session?.build ?? null,
    fileUrl: (encodedPath: string) => session ? `${session.files}${encodedPath}` : '',
    socketTarget: (held: string) => socketTarget(place, held, page),
    isFrameUrl: (url: string) => isFrameUrl(place, url),
    frameUrl: (id: string) => frames.get(id) ?? null,

    // Asked before every connection: a WebSocket that is refused does not say why.
    async session(): Promise<SessionAnswer> {
      const held = token()
      if (!held) return { kind: 'signed-out' }
      const response = await send('/api/session')
      if (response?.status === 401) {
        forget(held)
        return { kind: 'signed-out' }
      }
      if (!response?.ok) return { kind: 'unreachable' }
      const parsed = WebSession.safeParse(await response.json().catch(() => null))
      if (!parsed.success) return { kind: 'unreachable' }
      session = parsed.data
      return { kind: 'ok', session }
    },

    async signIn(code: string, name: string): Promise<SignInAnswer> {
      const response = await fetch('/api/sign-in', { ...json({ code, name }), cache: 'no-store' }).catch(() => null)
      if (response?.status === 403 || response?.status === 400) return 'refused'
      if (!response?.ok) return 'unreachable'
      const parsed = WebSignedIn.safeParse(await response.json().catch(() => null))
      if (!parsed.success) return 'unreachable'
      remember(parsed.data.token)
      return 'signed-in'
    },

    // A code for a paired phone to let this browser in by; null where there is no such phone, or a
    // gateway that does not know of it.
    async openScan(name: string): Promise<WebScanOpened | null> {
      const response = await fetch('/api/scan', { ...json({ name }), cache: 'no-store' }).catch(() => null)
      const parsed = response?.ok ? WebScanOpened.safeParse(await response.json().catch(() => null)) : null
      return parsed?.success ? parsed.data : null
    },
    // Signed in once it answers 'allowed'.
    async waitScan(token: string, signal: AbortSignal): Promise<WebScanState | 'unreachable'> {
      const response = await fetch('/api/scan/wait', { ...json({ token }), cache: 'no-store', signal }).catch(() => null)
      const parsed = response?.ok ? WebScanAnswer.safeParse(await response.json().catch(() => null)) : null
      if (!parsed?.success) return 'unreachable'
      if (parsed.data.state === 'allowed' && !signal.aborted) remember(token)
      return parsed.data.state
    },

    async createFrame(body: FrameBody): Promise<WebFrame | null> {
      const response = await send('/api/frames', json({ ...body, pageId: page }))
      const parsed = response?.ok ? WebFrame.safeParse(await response.json().catch(() => null)) : null
      if (!parsed?.success || !isFrameUrl(place, parsed.data.url)) return null
      frames.set(parsed.data.id, parsed.data.url)
      return parsed.data
    },
    async removeFrame(idOrUrl: string): Promise<void> {
      const id = frames.has(idOrUrl) ? idOrUrl : [...frames].find(([, url]) => url === idOrUrl)?.[0]
      if (!id) return
      frames.delete(id)
      await send(`/api/frames/${encodeURIComponent(id)}`, { method: 'DELETE' })
    },

    async drop(file: Blob & { name: string }): Promise<DropAnswer> {
      if (file.size > MAX_WEB_DROP_BYTES) return { problem: 'too-large' }
      const response = await send(`/api/drops?${new URLSearchParams({ name: file.name })}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file })
      if (response?.status === 413) return { problem: 'too-large' }
      const parsed = response?.ok ? WebDrop.safeParse(await response.json().catch(() => null)) : null
      return parsed?.success ? parsed.data : { problem: 'failed' }
    }
  }
}

export type GatewayApi = ReturnType<typeof createGatewayApi>
