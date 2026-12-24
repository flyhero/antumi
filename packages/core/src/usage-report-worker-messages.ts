import { z } from 'zod'
import { ModelPrice, UsageFilter, UsageHistory } from '@antumi/protocol'

export const ReportRequest = z.object({
  database: z.string(), filter: UsageFilter, now: z.number(),
  sessionsDir: z.string().nullable(), sessions: z.map(z.string(), z.string()), known: z.array(z.string()),
  folders: z.map(z.string(), z.string()), routed: z.set(z.string()), prices: z.array(ModelPrice)
})
export type ReportRequest = z.input<typeof ReportRequest>
export const ReportAnswer = z.object({ report: UsageHistory.omit({ scan: true }), folders: z.map(z.string(), z.string()) })
export type ReportAnswer = z.infer<typeof ReportAnswer>
