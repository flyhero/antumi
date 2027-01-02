import { MAX_CHANNEL_ANSWER_CHARS, channelPlatform, type ChannelPlatform, type ChatContextUse, type ChatItem, type ModelMetering } from '@antumi/protocol'
import { CHANNEL_TEXTS, type ChannelTexts } from './channel-texts'

// What an agent answered, made fit to post where a stranger reads it: nothing that looks like a
// secret, no path that tells of the machine, nothing the platform would read as a mention or a
// link of its own, and in pieces a message can hold. How long it runs is the agent's instructions'
// to say; here is only the ceiling (MAX_CHANNEL_ANSWER_CHARS).

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  // A Discord bot token: its bot's ID, a timestamp and a signature.
  /\b[MNO][A-Za-z0-9_-]{22,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
]

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// also: values to hide wherever they appear, such as the account the agent runs on.
export function redact(text: string, also: readonly string[] = [], hidden = CHANNEL_TEXTS.zh.hidden): { text: string; redacted: boolean } {
  let out = text
  for (const pattern of SECRETS) out = out.replace(pattern, hidden)
  for (const value of also) if (value.length >= 4) out = out.replace(new RegExp(literal(value), 'gi'), hidden)
  return { text: out, redacted: out !== text }
}

// A project's folder becomes its name and the home folder ~, so an answer does not say where
// things are on the machine. roots: each project's path and the name the agent knows it by.
export function withoutMachinePaths(text: string, home: string, roots: readonly { name: string; root: string }[]): string {
  let out = text
  for (const { name, root } of [...roots].sort((a, b) => b.root.length - a.root.length)) out = out.replaceAll(root, name)
  return home.length > 1 ? out.replaceAll(home, '~') : out
}

const escapeSlack = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

// Markdown outside code, as Slack writes it. The text is already escaped, so nothing in it is a
// mention or a link until one is made here, and only for an http(s) address.
function slackInline(text: string): string {
  return text
    .replace(/!?\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_all, label: string, url: string) => (/^https?:\/\//i.test(url) ? `<${url.replaceAll('|', '%7C')}|${label}>` : `${label} (${url})`))
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/__([^_\n]+)__/g, '*$1*')
    .replace(/~~([^~\n]+)~~/g, '~$1~')
}

const TABLE_ROW = /^\s*\|.*\|\s*$/

export function toSlack(markdown: string): string {
  const out: string[] = []
  let fenced = false
  let table: string[] = []
  const flush = () => {
    if (table.length) out.push('```', ...table, '```')
    table = []
  }
  for (const raw of escapeSlack(markdown).split('\n')) {
    if (/^\s*```/.test(raw)) {
      flush()
      fenced = !fenced
      out.push('```')
      continue
    }
    if (fenced) {
      out.push(raw)
      continue
    }
    // A table has no form in Slack: kept as typed, in a block that lines its columns up.
    if (TABLE_ROW.test(raw)) {
      table.push(raw.trim())
      continue
    }
    flush()
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(raw)
    if (heading) {
      out.push(`*${slackInline(heading[1] ?? '').replaceAll('*', '')}*`)
      continue
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw)
    // Inline code is left as typed; the rest of the line is converted around it.
    const convert = (line: string) => line.split(/(`[^`\n]*`)/).map((part, index) => (index % 2 ? part : slackInline(part))).join('')
    out.push(bullet ? `${bullet[1]}• ${convert(bullet[2] ?? '')}` : convert(raw))
  }
  if (fenced) out.push('```')
  flush()
  return out.join('\n')
}

// Markdown outside code, as Feishu's md tag reads it: a link or picture only to an http(s) address,
// and no tag, so <at user_id="all"> mentions nobody. Autolinks (<https://…>) stay.
function feishuInline(text: string): string {
  return text
    .replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_all, label: string, url: string) => (/^https?:\/\//i.test(url) ? `[${label || url}](${url})` : label))
    .replace(/(?<!!)\[([^\]\n]+)\]\(([^)\s]+)\)/g, (all, label: string, url: string) => (/^https?:\/\//i.test(url) ? all : `${label} (${url})`))
    .replace(/<(?=\/?[a-z])(?!https?:\/\/)/gi, '<​')
}

// Feishu's md tag has headings, lists, quotes and tables of its own, so the Markdown mostly stays.
export function toFeishu(markdown: string): string {
  const out: string[] = []
  let fenced = false
  let inTable = false
  for (const raw of markdown.split('\n')) {
    if (/^\s*```/.test(raw)) {
      fenced = !fenced
      out.push(raw)
      continue
    }
    if (fenced) {
      out.push(raw)
      continue
    }
    // A table it draws only with a blank line on either side.
    const row = TABLE_ROW.test(raw)
    if (row !== inTable && raw.trim() !== '' && out.length > 0 && out.at(-1)?.trim() !== '') out.push('')
    inTable = row
    out.push(raw.split(/(`[^`\n]*`)/).map((part, index) => (index % 2 ? part : feishuInline(part))).join(''))
  }
  if (fenced) out.push('```')
  return out.join('\n')
}

// Markdown outside code, as DingTalk's subset reads it: no strikethrough, a link only to an
// http(s) address, and a picture as a link, so an answer loads nothing from anywhere by itself.
function dingtalkInline(text: string): string {
  return text
    .replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_all, label: string, url: string) => (/^https?:\/\//i.test(url) ? `[${label || url}](${url})` : label))
    .replace(/(?<!!)\[([^\]\n]+)\]\(([^)\s]+)\)/g, (all, label: string, url: string) => (/^https?:\/\//i.test(url) ? all : `${label} (${url})`))
    .replace(/~~([^~\n]+)~~/g, '$1')
}

// DingTalk's Markdown has headings, quotes, emphasis, links and lists, but no code block or table:
// code is kept as a quote, line for line, and a table as its rows without the rule under the header.
export function toDingtalk(markdown: string): string {
  const out: string[] = []
  let fenced = false
  for (const raw of markdown.split('\n')) {
    if (/^\s*```/.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) {
      out.push(raw.trim() ? `> ${raw}` : '>')
      continue
    }
    if (TABLE_ROW.test(raw)) {
      if (/^\s*\|[\s|:-]+\|\s*$/.test(raw)) continue
      out.push(dingtalkInline(raw.trim().replace(/^\|\s*|\s*\|$/g, '').split(/\s*\|\s*/).join(' · ')))
      continue
    }
    out.push(raw.split(/(`[^`\n]*`)/).map((part, index) => (index % 2 ? part : dingtalkInline(part))).join(''))
  }
  return out.join('\n')
}

// Markdown outside code, as Discord reads it: a link only to an http(s) address, a picture as a link,
// and nothing that names everyone or a member. The connector allows no mention either way.
function discordInline(text: string): string {
  return text
    .replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_all, label: string, url: string) => (/^https?:\/\//i.test(url) ? `[${label || url}](${url})` : label))
    .replace(/(?<!!)\[([^\]\n]+)\]\(([^)\s]+)\)/g, (all, label: string, url: string) => (/^https?:\/\//i.test(url) ? all : `${label} (${url})`))
    .replace(/(?<!\w)@(everyone|here)\b/gi, '@\u200b$1')
    .replace(/<@/g, '<\u200b@')
}

// Discord's Markdown has headings to the third level, lists, quotes and code blocks, but no table:
// one is kept as typed, in a block that lines its columns up.
export function toDiscord(markdown: string): string {
  const out: string[] = []
  let fenced = false
  let table: string[] = []
  const flush = () => {
    if (table.length) out.push('```', ...table, '```')
    table = []
  }
  for (const raw of markdown.split('\n')) {
    if (!fenced && TABLE_ROW.test(raw)) {
      table.push(raw.trim())
      continue
    }
    flush()
    if (/^\s*```/.test(raw)) {
      fenced = !fenced
      out.push(raw)
      continue
    }
    if (fenced) {
      out.push(raw)
      continue
    }
    const deep = /^\s{0,3}#{4,6}\s+(.*)$/.exec(raw)
    const line = deep ? `**${(deep[1] ?? '').replaceAll('**', '')}**` : raw
    out.push(line.split(/(`[^`\n]*`)/).map((part, index) => (index % 2 ? part : discordInline(part))).join(''))
  }
  if (fenced) out.push('```')
  flush()
  return out.join('\n')
}

// As the platform writes text: its escaping and its marks for bold, links and code.
const FORMATTERS = { slack: toSlack, feishu: toFeishu, lark: toFeishu, dingtalk: toDingtalk, discord: toDiscord, wecom: (text) => toFeishu(text)
  .replace(/@(all|everyone)\b/gi, '@\u200b$1')
  .replace(/<@/g, '<\u200b@') } satisfies Record<ChannelPlatform, (markdown: string) => string>

// In pieces of at most limit, cut between paragraphs, else lines, else anywhere; a code block cut
// in two is closed in one piece and opened again in the next.
export function inPieces(text: string, limit: number, bytes = false): string[] {
  const length = (value: string) => bytes ? Buffer.byteLength(value) : value.length
  const pieces: string[] = []
  let rest = text
  const room = Math.max(limit - 8, 1)
  while (length(rest) > limit) {
    let end = Math.min(room, rest.length)
    while (bytes && length(rest.slice(0, end)) > room) end -= 1
    if (end > 0 && /[\uD800-\uDBFF]/.test(rest[end - 1] ?? '')) end -= 1
    const window = rest.slice(0, end)
    const cut = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n')].find((at) => at > end / 2) ?? Math.max(1, end)
    let piece = rest.slice(0, cut)
    rest = rest.slice(cut).replace(/^\n+/, '')
    if ((piece.match(/```/g) ?? []).length % 2 === 1) {
      piece += '\n```'
      rest = `\`\`\`\n${rest}`
    }
    pieces.push(piece)
  }
  if (rest.trim()) pieces.push(rest)
  return pieces
}

type AnswerContext = { home: string; roots: readonly { name: string; root: string }[]; hide: readonly string[]; texts?: ChannelTexts }

// An agent's answer formatted for a platform, before splitting into messages.
export function formatChannelAnswer(platform: ChannelPlatform, answer: string, context: AnswerContext): { text: string; redacted: boolean } {
  const texts = context.texts ?? CHANNEL_TEXTS.zh
  const cut = answer.length > MAX_CHANNEL_ANSWER_CHARS ? answer.slice(0, MAX_CHANNEL_ANSWER_CHARS).replace(/[\uD800-\uDBFF]$/, '') + `\n\n${texts.tooLong}` : answer
  const safe = redact(withoutMachinePaths(cut, context.home, context.roots), context.hide, texts.hidden)
  return { text: FORMATTERS[platform](safe.text), redacted: safe.redacted }
}

// An agent's answer as the messages to post for it.
export function channelMessages(platform: ChannelPlatform, answer: string, context: AnswerContext): { messages: string[]; redacted: boolean } {
  const { text, redacted } = formatChannelAnswer(platform, answer, context)
  return { messages: inPieces(text, channelPlatform(platform).textLimit, channelPlatform(platform).textBytes), redacted }
}

// A sentence of core's own (a refusal, a failure), which needs no more than escaping.
export function channelNotice(platform: ChannelPlatform, text: string): string {
  return FORMATTERS[platform](text)
}

export type ChannelStatsFooterInput = {
  durationMs: number | null
  usage: Extract<ChatItem, { kind: 'turn' }>['usage']
  metering: ModelMetering | null | undefined
  totalTokens: number | null
  toolCalls: number
}

// Past these a turn's stats line suggests it be looked at.
const STATS_WARN = { durationSec: 60, totalTokens: 150_000, toolCalls: 20 } as const

function summarizeTurnTokens(input: Pick<ChannelStatsFooterInput, 'usage' | 'metering' | 'totalTokens'>): {
  inputTokens: number | null
  output: number | null
  total: number | null
  cacheHitRate: number | null
} {
  if (input.metering?.models.length) {
    let totalInput = 0
    let totalOutput = 0
    let cacheRead = 0
    let hasCacheRead = false
    for (const model of input.metering.models) {
      totalInput += model.input
      totalOutput += model.output
      if (model.cacheRead !== null) {
        hasCacheRead = true
        cacheRead += model.cacheRead
      }
    }
    return {
      inputTokens: totalInput,
      output: totalOutput,
      total: totalInput + totalOutput,
      cacheHitRate: hasCacheRead && totalInput > 0 ? (cacheRead / totalInput) * 100 : null
    }
  }
  if (input.usage && 'input' in input.usage) {
    return { inputTokens: input.usage.input, output: input.usage.output, total: input.usage.input + input.usage.output, cacheHitRate: null }
  }
  if (input.usage && 'total' in input.usage) {
    return { inputTokens: null, output: null, total: input.usage.total, cacheHitRate: null }
  }
  return { inputTokens: null, output: null, total: input.totalTokens, cacheHitRate: null }
}

function evaluateChannelStats(input: ChannelStatsFooterInput): {
  durationSecText: string | null
  metricParts: string[]
  exceeded: string[]
} {
  const { inputTokens, output, total, cacheHitRate } = summarizeTurnTokens(input)
  const durationSecText = input.durationMs !== null ? `${(Math.max(0, input.durationMs) / 1000).toFixed(1)}s` : null
  const metricParts: string[] = []
  if (inputTokens !== null && output !== null && total !== null) {
    metricParts.push(`Token 输入 ${inputTokens.toLocaleString('en-US')} / 输出 ${output.toLocaleString('en-US')} / 合计 ${total.toLocaleString('en-US')}`)
  } else if (total !== null) {
    metricParts.push(`Token 合计 ${total.toLocaleString('en-US')}`)
  }
  if (cacheHitRate !== null) metricParts.push(`缓存命中 ${cacheHitRate.toFixed(1)}%`)
  metricParts.push(`工具调用 ${input.toolCalls} 次`)
  const durationLimitMs = STATS_WARN.durationSec * 1000
  const tokensLimit = STATS_WARN.totalTokens
  const toolsLimit = STATS_WARN.toolCalls
  const exceeded: string[] = []
  if (input.durationMs !== null && input.durationMs > durationLimitMs) exceeded.push(`耗时超过 ${durationLimitMs / 1000} 秒`)
  if (total !== null && total > tokensLimit) exceeded.push(`Token 超过 ${tokensLimit.toLocaleString('en-US')}`)
  if (input.toolCalls > toolsLimit) exceeded.push(`工具调用超过 ${toolsLimit} 次`)
  return { durationSecText, metricParts, exceeded }
}

export type FeishuReplyToolStep = {
  name: string
  title: string
  status: 'done' | 'failed' | 'interrupted' | 'running'
}

export type FeishuReplyCardInput = ChannelStatsFooterInput & {
  body: string
  toolSteps?: readonly FeishuReplyToolStep[]
  context?: ChatContextUse | null
  cumulativeUsage?: { input: number; output: number } | null
  // Duration, tool steps and usage. Absent or false: status and the reply body only.
  showExecutionStats?: boolean
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000
    return `${millions.toFixed(millions % 1 === 0 ? 0 : 1)}M`
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  }
  return String(Math.max(0, Math.round(value)))
}

// Feishu/Lark interactive cards cap their JSON content at 30 KB; stay below it with margin.
export const FEISHU_CARD_MAX_BYTES = 28_000

const MAX_CARD_TOOL_STEPS = 25
const MAX_CARD_TOOL_TITLE_CHARS = 120

function formatToolStepsMarkdown(steps: readonly FeishuReplyToolStep[]): string {
  const shown = steps.slice(0, MAX_CARD_TOOL_STEPS).map((step, index) => {
    const mark = step.status === 'failed' ? '✗' : step.status === 'interrupted' ? '⊘' : '✓'
    const cleanName = toFeishu(step.name.replaceAll('`', "'").trim() || 'tool')
    const rawTitle = step.title.replace(/\s+/g, ' ').trim()
    const clipped = rawTitle.length > MAX_CARD_TOOL_TITLE_CHARS ? `${rawTitle.slice(0, MAX_CARD_TOOL_TITLE_CHARS)}…` : rawTitle
    const titlePart = clipped ? ` \`${toFeishu(clipped.replaceAll('`', "'"))}\`` : ''
    return `${index + 1}. **${cleanName}**${titlePart} ${mark}`
  })
  if (steps.length > MAX_CARD_TOOL_STEPS) {
    shown.push(`… 其余 ${steps.length - MAX_CARD_TOOL_STEPS} 次工具调用已省略`)
  }
  return shown.join('\n')
}

// Single-card Feishu/Lark Schema 2.0 reply: status + duration, markdown body, collapsible tool
// process panel, and compact context / cumulative token / cache hit footer.
export function buildFeishuReplyCard(input: FeishuReplyCardInput): Record<string, unknown> {
  const stats = input.showExecutionStats === true
  const { durationSecText, exceeded } = evaluateChannelStats(input)
  const { inputTokens, output, total, cacheHitRate } = summarizeTurnTokens(input)
  const warning = stats && exceeded.length > 0
  const statusIcon = warning ? '⚠️' : '✅'
  const statusLine = durationSecText ? `${statusIcon} **已完成 · ${durationSecText}**` : `${statusIcon} **已完成**`

  // With stats off the card is the answer alone: a bare "done" tells the asker nothing.
  const elements: Record<string, unknown>[] = [
    ...(stats ? [{ tag: 'markdown', content: statusLine }] : []),
    { tag: 'markdown', content: input.body }
  ]

  const steps = input.toolSteps ?? []
  const toolCount = Math.max(input.toolCalls, steps.length)
  if (stats && toolCount > 0) {
    const panelBody = steps.length > 0 ? formatToolStepsMarkdown(steps) : `本轮共执行 ${toolCount} 次工具调用。`
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      padding: '8px 12px 8px 12px',
      vertical_spacing: '8px',
      border: { color: 'grey', corner_radius: '8px' },
      header: {
        title: { tag: 'plain_text', content: `📋 执行过程（${toolCount} 次工具调用）` },
        vertical_align: 'center',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180
      },
      elements: [{ tag: 'markdown', content: panelBody }]
    })
  }

  const footerParts: string[] = []
  if (input.context && input.context.used > 0) {
    if (input.context.window && input.context.window > 0) {
      const pct = Math.round((input.context.used / input.context.window) * 100)
      footerParts.push(`上下文 ${formatCompactTokens(input.context.used)}/${formatCompactTokens(input.context.window)} (${pct}%)`)
    } else {
      footerParts.push(`上下文 ${formatCompactTokens(input.context.used)}`)
    }
  }
  const cumIn = input.cumulativeUsage?.input ?? inputTokens
  const cumOut = input.cumulativeUsage?.output ?? output
  if (cumIn !== null && cumOut !== null) {
    footerParts.push(`累计 ↑${formatCompactTokens(cumIn)} ↓${formatCompactTokens(cumOut)}`)
  } else if (total !== null) {
    footerParts.push(`Token 合计 ${formatCompactTokens(total)}`)
  }
  if (cacheHitRate !== null) {
    footerParts.push(`缓存命中 ${cacheHitRate.toFixed(1).replace(/\.0$/, '')}%`)
  }
  if (stats && (footerParts.length > 0 || warning)) {
    const lines: string[] = []
    if (footerParts.length > 0) lines.push(footerParts.join(' · '))
    if (warning) lines.push(`⚠️ 建议优化：${exceeded.join('、')}`)
    elements.push({ tag: 'markdown', content: lines.join('\n'), text_size: 'notation' })
  }

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    body: {
      direction: 'vertical',
      vertical_spacing: '12px',
      elements
    }
  }
}
