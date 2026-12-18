import { CHANNEL_STATS_DEFAULTS, MAX_CHANNEL_ANSWER_CHARS, channelPlatform, type ChannelPlatform, type ChannelStatsThresholds, type ChatContextUse, type ChatItem, type ModelMetering } from '@antumi/protocol'
import type { ChannelCard } from './channel-cards'

// What an agent answered, made fit to post where a stranger reads it: nothing that looks like a
// secret, no path that tells of the machine, nothing the platform would read as a mention or a
// link of its own, and in pieces a message can hold. How long it runs is the agent's instructions'
// to say; here is only the ceiling (MAX_CHANNEL_ANSWER_CHARS).

const HIDDEN = '[已隐藏]'
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
]

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// also: values to hide wherever they appear, such as the account the agent runs on.
export function redact(text: string, also: readonly string[] = []): { text: string; redacted: boolean } {
  let out = text
  for (const pattern of SECRETS) out = out.replace(pattern, HIDDEN)
  for (const value of also) if (value.length >= 4) out = out.replace(new RegExp(literal(value), 'gi'), HIDDEN)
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

// As the platform writes text: its escaping and its marks for bold, links and code.
const FORMATTERS = { slack: toSlack, feishu: toFeishu, lark: toFeishu, dingtalk: toDingtalk, wecom: (text) => toFeishu(text)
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

export const TOO_LONG = '\n\n（回答过长，已截断）'

// An agent's answer as the messages to post for it.
export function channelMessages(platform: ChannelPlatform, answer: string, context: { home: string; roots: readonly { name: string; root: string }[]; hide: readonly string[] }): { messages: string[]; redacted: boolean } {
  const cut = answer.length > MAX_CHANNEL_ANSWER_CHARS ? answer.slice(0, MAX_CHANNEL_ANSWER_CHARS).replace(/[\uD800-\uDBFF]$/, '') + TOO_LONG : answer
  const safe = redact(withoutMachinePaths(cut, context.home, context.roots), context.hide)
  return { messages: inPieces(FORMATTERS[platform](safe.text), channelPlatform(platform).textLimit, channelPlatform(platform).textBytes), redacted: safe.redacted }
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
  thresholds?: ChannelStatsThresholds | null
}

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
  const durationLimitMs = (input.thresholds?.durationSec ?? CHANNEL_STATS_DEFAULTS.durationSec) * 1000
  const tokensLimit = input.thresholds?.totalTokens ?? CHANNEL_STATS_DEFAULTS.totalTokens
  const toolsLimit = input.thresholds?.toolCalls ?? CHANNEL_STATS_DEFAULTS.toolCalls
  const exceeded: string[] = []
  if (input.durationMs !== null && input.durationMs > durationLimitMs) exceeded.push(`耗时超过 ${durationLimitMs / 1000} 秒`)
  if (total !== null && total > tokensLimit) exceeded.push(`Token 超过 ${tokensLimit.toLocaleString('en-US')}`)
  if (input.toolCalls > toolsLimit) exceeded.push(`工具调用超过 ${toolsLimit} 次`)
  return { durationSecText, metricParts, exceeded }
}

// Compact execution summary text, with an optimization warning when any threshold is exceeded.
export function formatChannelStatsFooter(input: ChannelStatsFooterInput): string {
  const { metricParts, exceeded } = evaluateChannelStats(input)
  const parts: string[] = []
  if (input.durationMs !== null) parts.push(`耗时 ${(Math.max(0, input.durationMs) / 1000).toFixed(1)} 秒`)
  parts.push(...metricParts)
  return `📊 ${parts.join(' · ')}${exceeded.length ? `\n⚠️ 建议优化：${exceeded.join('、')}` : ''}`
}

// Standalone execution stats card sent before the reply body on Feishu/Lark.
export function buildChannelStatsCard(input: ChannelStatsFooterInput): ChannelCard {
  const { durationSecText, metricParts, exceeded } = evaluateChannelStats(input)
  const warning = exceeded.length > 0
  const prefix = warning ? '⚠️ 已完成' : '✅ 已完成'
  return {
    title: durationSecText ? `${prefix} · ${durationSecText}` : prefix,
    tone: warning ? 'orange' : 'green',
    sections: [metricParts.join(' · ')],
    buttons: [],
    ...(warning ? { note: `⚠️ 建议优化：${exceeded.join('、')}` } : {})
  }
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

const MAX_CARD_TOOL_STEPS = 25
const MAX_CARD_TOOL_TITLE_CHARS = 120

function formatToolStepsMarkdown(steps: readonly FeishuReplyToolStep[]): string {
  const shown = steps.slice(0, MAX_CARD_TOOL_STEPS).map((step, index) => {
    const mark = step.status === 'failed' ? '✗' : step.status === 'interrupted' ? '⊘' : '✓'
    const cleanName = step.name.replaceAll('`', "'").trim() || 'tool'
    const rawTitle = step.title.replace(/\s+/g, ' ').trim()
    const clipped = rawTitle.length > MAX_CARD_TOOL_TITLE_CHARS ? `${rawTitle.slice(0, MAX_CARD_TOOL_TITLE_CHARS)}…` : rawTitle
    const titlePart = clipped ? ` \`${clipped.replaceAll('`', "'")}\`` : ''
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
  const { durationSecText, exceeded } = evaluateChannelStats(input)
  const { inputTokens, output, total, cacheHitRate } = summarizeTurnTokens(input)
  const warning = exceeded.length > 0
  const statusIcon = warning ? '⚠️' : '✅'
  const statusLine = durationSecText ? `${statusIcon} **已完成 · ${durationSecText}**` : `${statusIcon} **已完成**`

  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: statusLine },
    { tag: 'markdown', content: input.body }
  ]

  const steps = input.toolSteps ?? []
  const toolCount = Math.max(input.toolCalls, steps.length)
  if (toolCount > 0) {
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
  if (footerParts.length > 0 || warning) {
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

export type FeishuApprovalCardInput = {
  toolTitle: string
  detail?: string | null
  allowToken: string
  denyToken: string
  approverLabel?: string | null
  resolved?: 'allow' | 'deny' | null
}

/**
 * Build a Feishu/Lark Schema 2.0 interactive card for owner tool-permission approval.
 * When `resolved` is set, buttons are disabled (grayed out) and the status header is updated.
 */
export function buildFeishuApprovalCard(input: FeishuApprovalCardInput): Record<string, unknown> {
  const label = input.approverLabel?.trim() || '宝子'
  const headerText = input.resolved === 'allow'
    ? '✅ **已允许执行**'
    : input.resolved === 'deny'
      ? '❌ **已拒绝执行**'
      : `🔐 **需要 ${label} 确认**`
  const summaryLines = [`**操作**：\`${input.toolTitle.replace(/`/g, '')}\``]
  const rawDetail = input.detail?.trim() ?? ''
  if (rawDetail && rawDetail !== '{}' && rawDetail !== '[]') {
    summaryLines.push(rawDetail.length > 300 ? `${rawDetail.slice(0, 300)}…` : rawDetail)
  }
  const resolved = Boolean(input.resolved)
  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: headerText },
    { tag: 'markdown', content: summaryLines.join('\n') },
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: input.resolved === 'allow' ? '已允许' : '允许本次' },
            type: resolved ? 'default' : 'primary',
            disabled: resolved,
            behaviors: [{ type: 'callback', value: { t: input.allowToken } }]
          }]
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: input.resolved === 'deny' ? '已拒绝' : '拒绝' },
            type: resolved ? 'default' : 'danger',
            disabled: resolved,
            behaviors: [{ type: 'callback', value: { t: input.denyToken } }]
          }]
        }
      ]
    },
    {
      tag: 'markdown',
      content: !input.resolved
        ? `仅限 ${label} 本人点击确认；也可在 Antumi 桌面端处理。`
        : input.resolved === 'allow'
          ? `${label} 已在飞书确认允许，正在继续执行。`
          : `${label} 已在飞书拒绝本次操作。`,
      text_size: 'notation'
    }
  ]
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    body: {
      direction: 'vertical',
      vertical_spacing: '10px',
      elements
    }
  }
}
