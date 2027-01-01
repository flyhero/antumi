import { z } from 'zod'
import type { UsageLimitHit } from '../../chat-items'

type Hit = Omit<UsageLimitHit, 'message'>

// A failed prompt's data: the service's own code for the error, and when a limit lifts (Unix seconds), at either place.
const LimitData = z.looseObject({
  code: z.union([z.number(), z.string()]).optional().catch(undefined),
  resetAt: z.unknown().optional(),
  extra: z.looseObject({ resetAt: z.unknown().optional() }).optional().catch(undefined)
})

// The account was used too often, as the service words it, or its codes for it (6000 to 6004), matched as whole values.
const TOO_OFTEN = /超出频率限制|exceeds? (?:the )?frequency limit|错误码 600[0-4](?![\w.])|["']code["']\s*:\s*["']?600[0-4](?![\w.])/i
const SPENT_CODE = 14018

function resetFromData(data: z.infer<typeof LimitData> | undefined): number | null {
  for (const value of [data?.resetAt, data?.extra?.resetAt]) {
    const seconds = Number(value ?? NaN)
    if (Number.isFinite(seconds) && seconds > 0) return seconds > 1e12 ? seconds : seconds * 1000
  }
  return null
}

function resetFromText(message: string): number | null {
  const reset = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s+UTC([+-])(\d{1,2})(?::([0-5]\d))?(?![\d:])/i.exec(message)
  const timestamp = reset ? Date.parse(`${reset[1]}T${reset[2]}${reset[3]}${reset[4]!.padStart(2, '0')}:${reset[5] ?? '00'}`) : NaN
  return Number.isFinite(timestamp) ? timestamp : null
}

export function limitReset(message: string, data?: unknown): number | null {
  return resetFromData(LimitData.safeParse(data).data) ?? resetFromText(message)
}

export function usedTooOften(message: string, data?: unknown): boolean {
  const code = Number(LimitData.safeParse(data).data?.code)
  return TOO_OFTEN.test(message) || (Number.isInteger(code) && code >= 6000 && code <= 6004)
}

// CodeBuddy's own words for an account with nothing left name where to buy more: 额度已用尽 alone can be a model
// upstream's quota. A limit on how often it is used counts only with the time it lifts.
export function codebuddyUsageLimit(message: string, data?: unknown): Hit | null {
  if (usedTooOften(message, data)) {
    const resetsAt = limitReset(message, data)
    return resetsAt === null ? null : { throttled: true, resetsAt }
  }
  const spent = /额度已?用尽/.test(message) && /购买加量包|codebuddy\.(?:cn|ai)\/profile\/usage/i.test(message)
  return spent || Number(LimitData.safeParse(data).data?.code) === SPENT_CODE ? { resetsAt: null } : null
}
