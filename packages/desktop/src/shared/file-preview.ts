import { hostKey, hostLocation, type HostKey } from './backend-location'

// Files shown in a frame or an image: antumi-preview://<host>/<path>, read by main from that host. The
// renderer fills the host in from what it is showing, never from what an agent or a file wrote.
export const PREVIEW_SCHEME = 'antumi-preview'

// A DNS label holds 63 characters at most.
const LABEL_BYTES = 30

// This machine is `local`. A distro or an ssh destination may hold anything a URL's host cannot
// (`dev@box:22`, capitals, 中文), so its bytes go in hex, as `ssh.x6465…`: the letter before each
// label's digits keeps the last one from being read as an IPv4 number.
export function previewOrigin(host: HostKey): string {
  if (host === 'local') return `${PREVIEW_SCHEME}://local`
  const colon = host.indexOf(':')
  const bytes = new TextEncoder().encode(host.slice(colon + 1))
  const labels: string[] = []
  for (let at = 0; at < bytes.length; at += LABEL_BYTES) {
    labels.push(`x${[...bytes.subarray(at, at + LABEL_BYTES)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`)
  }
  return `${PREVIEW_SCHEME}://${host.slice(0, colon)}.${labels.join('.')}`
}

// The host a preview URL names; null for a URL previewOrigin() would not have made.
export function previewHost(url: string): HostKey | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== `${PREVIEW_SCHEME}:` || parsed.port || parsed.username || parsed.password) return null
  if (parsed.hostname === 'local') return 'local'
  const [kind, ...labels] = parsed.hostname.split('.')
  if (labels.length === 0 || !labels.every((label) => /^x(?:[0-9a-f]{2})+$/.test(label))) return null
  const bytes = labels.flatMap((label) => (label.slice(1).match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)))
  let name: string
  try {
    name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes))
  } catch {
    return null
  }
  const location = hostLocation(`${kind}:${name}`)
  if (!location) return null
  const host = hostKey(location)
  return previewOrigin(host) === `${PREVIEW_SCHEME}://${parsed.hostname}` ? host : null
}

// Whether a frame showing one host's file is being led to another's, which only the renderer may do.
export function leavesPreviewHost(from: string, to: string): boolean {
  const host = previewHost(from)
  return host !== null && to.startsWith(`${PREVIEW_SCHEME}:`) && previewHost(to) !== host
}
