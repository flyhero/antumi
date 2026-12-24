import { BlockList, isIP } from 'node:net'
import { isLocalHost } from '@antumi/protocol'

// Loopback, the private ranges, link-local and the carrier's (which Tailscale numbers a user's own
// computers from), whichever of a host's literal spellings: the URL parser has made one of them by
// now. BlockList reads an IPv4 address mapped into IPv6 as the first; one behind NAT64 is listed too.
// 198.18.0.0/15 is left out: a local proxy that answers for every name (Clash's fake-ip) uses it.
const near = new BlockList()
for (const [net, prefix] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) {
  near.addSubnet(net, prefix, 'ipv4')
  near.addSubnet(`64:ff9b::${net}`, 96 + prefix, 'ipv6')
}
for (const [net, prefix] of [['::', 96], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['64:ff9b:1::', 48]] as const) near.addSubnet(net, prefix, 'ipv6')

// Whether an address is of this computer or the network it is in, by what it says alone; what a name
// resolves to is NearNames' to say.
export function inOwnNetwork(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '')
  return isLocalHost(name) || near.check(name, name.includes(':') ? 'ipv6' : 'ipv4')
}

// Whether a tab of another machine's may be at an address at all: the web, and what a page makes for
// itself. Every other scheme names something of this computer (file:, chrome:, devtools:), which that
// machine's core would then read, and which its agent never means: its files are its own machine's.
export function isPageAddress(address: string): boolean {
  try {
    const { protocol, pathname } = new URL(address)
    return ['http:', 'https:', 'data:', 'blob:'].includes(protocol) || (protocol === 'about:' && (pathname === 'blank' || pathname === 'srcdoc'))
  } catch {
    return false
  }
}

// What a plugin's tab may show when its core is on another machine: its session goes out from this
// computer, so a page from here would be read back to that machine.
export function refusedFromElsewhere(address: string): boolean {
  if (address === 'about:blank') return false
  try {
    const url = new URL(address)
    return (url.protocol !== 'http:' && url.protocol !== 'https:') || inOwnNetwork(url.hostname)
  } catch {
    return true
  }
}

// What of a session answers for a name, as its own requests are answered.
export type NameResolver = { resolveHost(host: string): Promise<{ endpoints: readonly { address: string }[] }> }

const NAME_KEPT_MS = 10_000
const NAMES_KEPT = 200

// Whether a public name leads to this computer or its network (localtest.me is 127.0.0.1). An answer
// is kept for a moment, as a page's redirects and frames ask for the same few names. Not covered: a
// name that changes its answer between this and the connection, or that only a proxy resolves, which
// is let through as nothing here says where it leads.
export class NearNames {
  private readonly answers = new Map<string, { at: number; near: Promise<boolean> }>()

  // The address is an http or https one that refusedFromElsewhere() let through.
  leadsHere(address: string, resolver: NameResolver): Promise<boolean> {
    const host = new URL(address).hostname
    if (isIP(host.replace(/^\[|\]$/g, ''))) return Promise.resolve(false)
    const known = this.answers.get(host)
    if (known && Date.now() - known.at < NAME_KEPT_MS) return known.near
    const near = resolver.resolveHost(host).then(({ endpoints }) => endpoints.some(({ address }) => inOwnNetwork(address)), () => {
      this.answers.delete(host)
      return false
    })
    this.answers.delete(host)
    this.answers.set(host, { at: Date.now(), near })
    for (const oldest of this.answers.keys()) {
      if (this.answers.size <= NAMES_KEPT) break
      this.answers.delete(oldest)
    }
    return near
  }
}
