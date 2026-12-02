function validPort(port: string): boolean {
  if (!/^\d{1,5}$/.test(port)) return false
  const value = Number(port)
  return value >= 1 && value <= 65535
}

// Only http(s) URLs with a non-empty host may be opened from chat Markdown; other schemes
// (file:, tel:, intent:, javascript:) and relative paths stay plain text.
export function safeMarkdownLink(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return null
  const schemeMatch = /^(https?):\/\//i.exec(trimmed)
  const scheme = schemeMatch?.[1]?.toLowerCase()
  if (!schemeMatch || !scheme) return null
  const rest = trimmed.slice(schemeMatch[0].length)
  const authorityEnd = rest.search(/[/?#]/)
  const authority = authorityEnd < 0 ? rest : rest.slice(0, authorityEnd)
  // Reject empty authority, whitespace, or backslashes that split hosts differently across parsers.
  if (authority.length === 0 || /[\s\\]/.test(authority)) return null
  const at = authority.lastIndexOf('@')
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority
  if (hostPort.length === 0 || hostPort.startsWith(':')) return null
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']')
    if (close <= 1) return null
    const ipv6 = hostPort.slice(1, close)
    if (!ipv6.includes(':') || !/^[0-9a-fA-F:.]+$/.test(ipv6)) return null
    const afterBracket = hostPort.slice(close + 1)
    if (afterBracket.length > 0 && (!afterBracket.startsWith(':') || !validPort(afterBracket.slice(1)))) return null
  } else {
    if (hostPort.includes('[') || hostPort.includes(']')) return null
    const colon = hostPort.indexOf(':')
    if (colon >= 0) {
      if (hostPort.indexOf(':', colon + 1) >= 0) return null
      if (!validPort(hostPort.slice(colon + 1))) return null
    }
  }
  return `${scheme}://${rest}`
}
