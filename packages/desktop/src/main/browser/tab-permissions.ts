import type { Session, WebContents } from 'electron'

// What a page in a built-in browser tab may have. Electron grants every request a session has no
// handler for: a page could turn on the camera, read the location or open another app, nobody asked.
// These Chrome gives unasked.
const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'screen-wake-lock', 'persistent-storage', 'mediaKeySystem'])
// Asked about, as Chrome asks. A frame may ask only for its own cookies (an embedded sign-in).
const ASKED = [
  'media', 'geolocation', 'notifications', 'openExternal', 'clipboard-read', 'fileSystem', 'pointerLock',
  'local-network', 'local-network-access', 'loopback-network'
] as const
const ASKED_BY_FRAMES = ['storage-access', 'top-level-storage-access'] as const
export type AskedPermission = (typeof ASKED)[number] | (typeof ASKED_BY_FRAMES)[number]

// detail: what else the answer is for, shown with the question: an app's link, a file, the site a
// frame is in.
export type TabPermissionRequest = { origin: string; permission: AskedPermission; detail: string | null }
export type TabPermissionAsk = (contents: WebContents, request: TabPermissionRequest) => Promise<boolean>

const QUESTIONS_A_MINUTE = 3
type Questions = { answers: Map<string, Promise<boolean>>; last: Promise<unknown>; recent: { until: number }[] }

// Asks once for the same request in a tab, one question at a time and a few a minute, so a page
// cannot pile dialogs up. Answers go with the tab.
export function askingOnce(ask: TabPermissionAsk, now: () => number = Date.now): (tab: object, contents: WebContents, request: TabPermissionRequest) => Promise<boolean> {
  const tabs = new WeakMap<object, Questions>()
  return (tab, contents, request) => {
    const questions = tabs.get(tab) ?? { answers: new Map(), last: Promise.resolve(), recent: [] }
    tabs.set(tab, questions)
    const key = JSON.stringify([request.origin, request.permission, request.detail])
    const known = questions.answers.get(key)
    if (known) return known
    questions.recent = questions.recent.filter((question) => question.until > now())
    if (questions.recent.length >= QUESTIONS_A_MINUTE) return Promise.resolve(false)
    const question = { until: Infinity }
    questions.recent.push(question)
    const answer = questions.last.then(() => ask(contents, request)).catch(() => false).finally(() => { question.until = now() + 60_000 })
    questions.last = answer
    questions.answers.set(key, answer)
    return answer
  }
}

// Asks only in a tab the user opened, and not while it is shared: a page the agent went to is not one
// they chose. Refused anywhere else, and if the tab was shared while the question was open.
export function askingInUserTabs(ask: TabPermissionAsk, tabOf: (contents: WebContents) => { userOwned: boolean; conversationId: string | null } | null): TabPermissionAsk {
  const askOnce = askingOnce(ask)
  const userTab = (contents: WebContents) => {
    const tab = tabOf(contents)
    return tab?.userOwned && tab.conversationId === null ? tab : null
  }
  return async (contents, request) => {
    const tab = userTab(contents)
    return tab !== null && await askOnce(tab, contents, request) && userTab(contents) === tab
  }
}

function originOf(url: string): string | null {
  try {
    const { origin, protocol } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' ? origin : null
  } catch {
    return null
  }
}

type Details = Parameters<NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>>[3]

// The question a request comes to; null for one refused unasked.
export function permissionRequest(permission: string, details: Details, pageUrl: string): TabPermissionRequest | null {
  const origin = originOf(details.requestingUrl)
  const asked = ASKED_BY_FRAMES.find((each) => each === permission) ?? (details.isMainFrame ? ASKED.find((each) => each === permission) : undefined)
  if (!origin || !asked) return null
  // Capturing the screen is a media request too, one that names neither camera nor microphone.
  if (asked === 'media' && !('mediaTypes' in details && details.mediaTypes?.length)) return null
  const detail = 'externalURL' in details ? details.externalURL : 'filePath' in details ? details.filePath
    : 'mediaTypes' in details ? details.mediaTypes?.toSorted().join(', ') : details.isMainFrame ? null : originOf(pageUrl)
  return { origin, permission: asked, detail: detail ?? null }
}

// For the tabs' own session and each plugin's.
export function guardTabPermissions(session: Pick<Session, 'setPermissionCheckHandler' | 'setPermissionRequestHandler'>, ask: TabPermissionAsk): void {
  const allowed = (permission: string, isMainFrame: boolean) => isMainFrame && ALLOWED.has(permission)
  // What the user said yes to, which a page then reads as granted (Notification.permission).
  const granted = new WeakMap<WebContents, Set<string>>()
  session.setPermissionCheckHandler((contents, permission, origin, details) =>
    allowed(permission, details.isMainFrame) || Boolean(contents && granted.get(contents)?.has(`${originOf(origin)} ${permission}`)))
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (allowed(permission, details.isMainFrame)) return callback(true)
    const request = permissionRequest(permission, details, contents.getURL())
    if (!request) return callback(false)
    ask(contents, request).then((yes) => {
      if (yes) granted.set(contents, (granted.get(contents) ?? new Set()).add(`${request.origin} ${permission}`))
      callback(yes)
    }, () => callback(false))
  })
}
