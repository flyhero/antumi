import { z } from 'zod'
import type { UsageLimitHit } from '../../chat-items'
import type { AcpDialect } from '../acp/acp-dialect'
import { codebuddyDialect, codebuddyModelMeta } from '../codebuddy/codebuddy-dialect'
import { limitReset, usedTooOften } from '../codebuddy/codebuddy-limits'

const WorkbuddyModelMeta = z.looseObject({ credits: z.unknown().optional(), maxInputTokens: z.unknown().optional() })
// A failed prompt's data carries the service's own code for the error (data.code, 14018 for an account out of credits).
const PromptErrorData = z.looseObject({ code: z.union([z.number(), z.string()]).optional() })

// What the CLI states for a model's cost, "x0.29 credits": the multiplier of the credits a turn costs, which is what a
// user compares models by. Null for any other words.
export function creditRate(words: unknown): string | null {
  return typeof words === 'string' ? /^\s*(x\d+(?:\.\d+)?)\s*credits?\s*$/i.exec(words)?.[1]?.toLowerCase() ?? null : null
}

// The CLI's words for a stop on quota, as its own classifier lists them (2.176.0): its heading ("Quota exceeded: …") for spent credits
// and for a rate limit alike. Said with 频率限制 or "rate limit", a rate limit.
const QUOTA_STOP = new RegExp([
  String.raw`exceeded your current quota`, String.raw`\binsufficient_quota\b`, String.raw`credit balance is too low`, String.raw`\bbilling_hard_limit_reached\b`,
  String.raw`\bquota (?:exhausted|exceeded)\b`, String.raw`\b(?:no available|insufficient) credits?\b`, String.raw`\bcredits? exhausted\b`,
  '额度已?用尽', '额度已用完', '额度不足', '积分已?用[尽完]'
].join('|'), 'i')
// An account with no credits left, only as WorkBuddy itself says it: "Credits exhausted", 额度已用尽, or its code for it, 14018
// (UsageLimitUserExhausted), which promptError puts in the turn's error (or a reply's own JSON carries). Not "Quota exceeded" alone:
// the CLI (2.176, 2.189) puts that before rate limits and overloads too, which lift in seconds. Nor insufficient_quota or 额度不足,
// which can be a model upstream's own quota rather than the account's credits. The code is matched as a whole value, as the CLI's
// integer codes are: 140185 and "14018abc" are not it. It gives no reset time.
const OUT_OF_CREDITS = /\bcredits? exhausted\b|额度已?用尽|错误码 14018(?![\w.])|["']code["']\s*:\s*(?:14018|"14018"|'14018')(?![\w.])/i
export function workbuddyUsageLimit(message: string, data?: unknown): Omit<UsageLimitHit, 'message'> | null {
  // One that says when it lifts is waited out, or left for another account; one that does not is only told.
  if (usedTooOften(message, data) || (/频率限制|rate[ -]limit/i.test(message) && QUOTA_STOP.test(message))) {
    const resetsAt = limitReset(message, data)
    return resetsAt === null ? { rateLimited: true, resetsAt } : { throttled: true, resetsAt }
  }
  return OUT_OF_CREDITS.test(message) ? { resetsAt: null } : null
}

// The turn's error for a sign-in the service refused. The CLI's own words ("Authentication required: 401 … Please use /login …") send
// the user to a command that is not theirs, and name the token variable Antumi sets; Antumi says where to sign in instead.
const LOGIN_REFUSED = 'WorkBuddy 的账号登录被服务拒绝（401）：请在设置 → 账号里重新登录这个账号；用 API Key 的账号请检查 Key。如果刚登录过就这样，请隔一段时间再登录，反复登录可能让账号受限。'
// Only a 401 that says authentication is required: a 403, a proxy's error or a provider's own words are not a sign-in ended.
export const workbuddyLoginRefused = (message: string): boolean => message === LOGIN_REFUSED || (/\b401\b/.test(message) && /authentication required/i.test(message))

// A failed prompt's words, with the service's code for the error where its data names one (the CLI's business codes are 1000 and up).
export function workbuddyPromptError(detail: string | null, error: { message: string; data?: unknown }): string {
  const said = detail && detail !== error.message ? `${error.message}：${detail}` : error.message
  if (workbuddyLoginRefused(said)) return LOGIN_REFUSED
  const code = Number(PromptErrorData.safeParse(error.data).data?.code)
  return Number.isSafeInteger(code) && code >= 1000 && !said.includes(`错误码 ${code}`) ? `${said}（错误码 ${code}）` : said
}

// What the CLI's ImageGen answers, as text in the call's raw output.
const RawText = z.looseObject({ text: z.string() })
const ImageResult = z.looseObject({ type: z.literal('image_gen_tool_result'), images: z.array(z.looseObject({ localPath: z.string() })) })
export function workbuddyImageFiles(rawOutput: unknown): string[] {
  const said = RawText.safeParse(rawOutput).data?.text
  if (!said?.includes('image_gen_tool_result')) return []
  try {
    return ImageResult.safeParse(JSON.parse(said)).data?.images.map((image) => image.localPath) ?? []
  } catch {
    return []
  }
}

// WorkBuddy runs on the published CodeBuddy Code CLI (`codebuddy --acp`): its modes, tools, plan review, subagents,
// steering and rewind are CodeBuddy's, so it is that dialect, with the credits of its own site read from each model.
export const workbuddyDialect: AcpDialect = {
  ...codebuddyDialect,
  name: 'WorkBuddy',
  idPrefix: 'workbuddy',
  usageLimit: workbuddyUsageLimit,
  promptError: workbuddyPromptError,
  toolImageFiles: workbuddyImageFiles,
  // A model's credit multiplier, window and reasoning levels are in its _meta, not where the standard puts them.
  modelMeta: (meta) => {
    const fields = WorkbuddyModelMeta.safeParse(meta).data
    const contextWindow = typeof fields?.maxInputTokens === 'number' && Number.isInteger(fields.maxInputTokens) ? fields.maxInputTokens : null
    return { ...codebuddyModelMeta(meta), costRate: creditRate(fields?.credits), contextWindow }
  }
}
