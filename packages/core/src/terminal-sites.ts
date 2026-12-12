import { ALLOW_SITE_ALWAYS, isLocalHost, type ChatDecision } from '@antumi/protocol'
import type { BrowserSiteStore } from './browser-sites'
import { hostsFromCommand } from './command-hosts'

// How long a terminal run waits on the site card before telling the agent to try again once the
// user has answered; the same shape as a browser navigation's wait.
export const TERMINAL_SITE_WAIT_MS = 20_000

// allow: run. ask: the command could not be read, so the terminal's own approval card asks.
export type TerminalSiteDecision = 'allow' | 'ask' | 'awaiting' | 'denied'

// The browser's site gate, reused for commands Antumi's own terminal runs: a host the user allowed
// in the browser passes, anything else asks the same card. It is a speed bump for recognised fetch
// commands, not a boundary: agent shell tools outside Antumi, scripts and raw sockets are not seen.
export class TerminalSites {
  private readonly allowed = new Map<string, Set<string>>()

  constructor(
    private readonly sites: Pick<BrowserSiteStore, 'allows' | 'allow'>,
    private readonly ask: (conversationId: string, host: string, url: string) => Promise<ChatDecision | typeof ALLOW_SITE_ALWAYS>,
    private readonly waitMs = TERMINAL_SITE_WAIT_MS,
    private readonly visited?: (conversationId: string, url: string) => void
  ) {}

  async permit(conversationId: string, command: string): Promise<TerminalSiteDecision> {
    const { hosts, unknown } = hostsFromCommand(command)
    if (unknown) return 'ask'
    for (const host of hosts) {
      if (isLocalHost(host)) continue
      const url = host.includes(':') ? `https://[${host}]/` : `https://${host}/`
      if (this.sites.allows(host) || this.allowed.get(conversationId)?.has(host)) {
        this.visited?.(conversationId, url)
        continue
      }
      const asked = Promise.resolve().then(() => this.ask(conversationId, host, url)).then(
        (decision): ChatDecision => {
          // Not also for the conversation: taking the site back off the list is to ask again.
          if (decision === ALLOW_SITE_ALWAYS) { this.sites.allow(host); return 'allowForSession' }
          if (decision === 'allowForSession') this.remember(this.allowed, conversationId, host)
          return decision
        },
        (): ChatDecision => 'deny'
      )
      const decision = await Promise.race([asked, new Promise<null>((resolve) => setTimeout(() => resolve(null), this.waitMs).unref())])
      if (decision === null) return 'awaiting'
      if (decision === 'deny') return 'denied'
      this.visited?.(conversationId, url)
    }
    return 'allow'
  }

  private remember(map: Map<string, Set<string>>, conversationId: string, host: string): void {
    const hosts = map.get(conversationId) ?? new Set<string>()
    hosts.add(host)
    map.set(conversationId, hosts)
  }
}
