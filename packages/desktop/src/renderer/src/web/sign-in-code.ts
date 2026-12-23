import { webSignInCode } from '@antumi/protocol'

// The code in what the user pasted: a whole link, its fragment, or the code alone.
export function pastedSignInCode(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const hash = trimmed.indexOf('#')
  if (hash >= 0) return webSignInCode(trimmed.slice(hash))
  return /^[\w-]+$/.test(trimmed) ? trimmed : null
}

// The code the page was opened with, taken out of the address bar and the history at once.
export function takeSignInCode(location: Pick<Location, 'hash' | 'pathname' | 'search'>, history: Pick<History, 'replaceState'>): string | null {
  const code = webSignInCode(location.hash)
  if (code) history.replaceState(null, '', `${location.pathname}${location.search}`)
  return code
}

const BROWSERS = [['Edg/', 'Edge'], ['OPR/', 'Opera'], ['Firefox/', 'Firefox'], ['Chrome/', 'Chrome'], ['Safari/', 'Safari']] as const
const SYSTEMS = [['Windows', 'Windows'], ['Android', 'Android'], ['iPhone', 'iOS'], ['iPad', 'iPadOS'], ['Mac OS X', 'macOS'], ['CrOS', 'ChromeOS'], ['Linux', 'Linux']] as const

// What the list of signed-in browsers calls this one. The first match counts: Edge says Chrome and
// Safari too, and Chrome says Safari.
export function browserName(userAgent: string): string {
  const find = (names: readonly (readonly [string, string])[]) => names.find(([mark]) => userAgent.includes(mark))?.[1]
  return [find(BROWSERS), find(SYSTEMS)].filter(Boolean).join(' · ') || 'Browser'
}
