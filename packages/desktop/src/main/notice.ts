import { z } from 'zod'
import type { HostKey } from '../shared/backend-location'

// What the renderer says and where a click leads; the target is handed back as it came.
const Notice = z.object({ title: z.string().max(200), body: z.string().max(1000), target: z.unknown() })

// A notice of a host the app is not on is not shown: its click would open the same id of another.
export function readNotice(named: unknown, notice: unknown, connected: (host: unknown) => HostKey | null): { title: string; body: string; click: { host: HostKey; target: unknown } } | null {
  const parsed = Notice.safeParse(notice)
  const host = connected(named)
  if (!parsed.success || !host) return null
  const { title, body, target } = parsed.data
  return { title, body, click: { host, target } }
}
