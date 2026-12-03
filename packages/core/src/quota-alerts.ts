import { randomUUID } from 'node:crypto'
import { agentDescriptor, QUOTA_STALE_MS, usageAccount, usageLevel, type AgentUsage, type QuotaAlert } from '@antumi/protocol'

type Reading = 'normal' | 'low' | 'exhausted'
type Sample = Omit<QuotaAlert, 'id' | 'level'>

// The first valid reading establishes a baseline. A failed poll leaves the last good state intact.
export class QuotaAlerts {
  private readonly last = new Map<string, { reading: Reading; at: number }>()

  constructor(private readonly emit: (alert: QuotaAlert) => void) {}

  observe(sample: Sample, reading: Reading, at: number): void {
    const key = JSON.stringify([sample.target, sample.window, sample.model])
    const previous = this.last.get(key)
    if (previous && at < previous.at) return
    this.last.set(key, { reading, at })
    if (!previous || reading === previous.reading) return
    const level = reading === 'normal' || (reading === 'low' && previous.reading === 'exhausted') ? 'restored' : reading
    this.emit({ ...sample, level, id: randomUUID() })
  }

  agent(usage: AgentUsage, now: number): void {
    if (usage.status !== 'ok' || now - usage.updatedAt > QUOTA_STALE_MS) return
    const account = usageAccount(usage)
    const target = { kind: 'agent', agent: usage.agent, account } as const
    const subject = [agentDescriptor(usage.agent).label, account].join(' · ')
    for (const window of usage.windows) {
      if (window.resetsAt !== null && window.resetsAt <= now) continue
      const reading = window.usedPercent >= 100 ? 'exhausted' : usageLevel(window.usedPercent) === 'critical' ? 'low' : 'normal'
      this.observe({ target, subject, window: window.kind, model: window.model, resetsAt: window.resetsAt }, reading, usage.updatedAt)
    }
  }
}
