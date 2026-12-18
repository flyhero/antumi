import { describe, expect, it } from 'vitest'
import { MAX_CHANNEL_ANSWER_CHARS } from '@antumi/protocol'
import { buildChannelStatsCard, buildFeishuApprovalCard, buildFeishuReplyCard, channelMessages, formatChannelStatsFooter, inPieces, redact, toDingtalk, toFeishu, toSlack, withoutMachinePaths } from './channel-output'

describe('what is posted for an agent', () => {
  it('hides what looks like a secret, and the values it is told to', () => {
    const cases = [
      'xoxb-1234567890-abcdefghij', 'xapp-1-A0B1C2D3E4-5566778899', 'sk-ant-api03-abcdefghijklmnopqrstuvwx', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'github_pat_11ABCDEFG0abcdefghijkl',
      'AKIAIOSFODNN7EXAMPLE', 'AIzaSyA-abcdefghijklmnopqrstuvwxyz012', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N'
    ]
    for (const secret of cases) expect(redact(`token: ${secret} end`), secret).toEqual({ text: 'token: [已隐藏] end', redacted: true })
    expect(redact('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----\nafter').text).toBe('[已隐藏]\nafter')
    expect(redact('ask Owner@Example.com', ['owner@example.com'])).toEqual({ text: 'ask [已隐藏]', redacted: true })
    expect(redact('see auth.ts line 3')).toEqual({ text: 'see auth.ts line 3', redacted: false })
  })

  it('says a project by its name and the home folder as ~', () => {
    const roots = [{ name: 'app', root: '/Users/me/code/app' }]
    expect(withoutMachinePaths('/Users/me/code/app/src/a.ts and /Users/me/.ssh', '/Users/me', roots)).toBe('app/src/a.ts and ~/.ssh')
  })

  it('leaves nothing Slack would read as a mention or a link of its own', () => {
    expect(toSlack('<!channel> ping <@U123> & <https://evil.example|click>')).toBe('&lt;!channel&gt; ping &lt;@U123&gt; &amp; &lt;https://evil.example|click&gt;')
    expect(toSlack('```\n<!here>\n```')).toBe('```\n&lt;!here&gt;\n```')
  })

  it('writes Markdown the way Slack does', () => {
    expect(toSlack('# Title\n\n**bold** and ~~gone~~, see [docs](https://example.com/a?b=1&c=2)\n- one\n  - two `**kept**`')).toBe(
      '*Title*\n\n*bold* and ~gone~, see <https://example.com/a?b=1&amp;c=2|docs>\n• one\n  • two `**kept**`')
    expect(toSlack('[run](javascript:alert(1))')).toBe('run (javascript:alert(1))')
    expect(toSlack('| a | b |\n|---|---|\n| 1 | 2 |\nafter')).toBe('```\n| a | b |\n|---|---|\n| 1 | 2 |\n```\nafter')
    expect(toSlack('```ts\nconst a = **b**\n')).toBe('```\nconst a = **b**\n\n```')
  })

  it('leaves nothing Feishu would read as a mention, and links only to the web', () => {
    expect(toFeishu('<at user_id="all"></at> hi </at><u>x</u>')).toBe('<​at user_id="all"><​/at> hi <​/at><​u>x<​/u>')
    expect(toFeishu('`<at user_id="all">` and <https://example.com>')).toBe('`<at user_id="all">` and <https://example.com>')
    expect(toFeishu('[run](javascript:alert(1)) [ok](https://example.com) ![pic](img_v3_abc) ![shot](https://example.com/a.png)')).toBe(
      'run (javascript:alert(1)) [ok](https://example.com) pic [shot](https://example.com/a.png)')
    expect(toFeishu('```\n<at user_id="all">\n```')).toBe('```\n<at user_id="all">\n```')
  })

  it('keeps Markdown for Feishu, a table set apart by blank lines', () => {
    expect(toFeishu('# Title\n**bold** and ~~gone~~\n- one')).toBe('# Title\n**bold** and ~~gone~~\n- one')
    expect(toFeishu('before\n| a | b |\n|---|---|\n| 1 | 2 |\nafter')).toBe('before\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nafter')
    expect(toFeishu('```ts\nconst a = 1')).toBe('```ts\nconst a = 1\n```')
  })

  it('writes what DingTalk cannot draw as what it can: code as a quote, a table as rows', () => {
    expect(toDingtalk('# Title\n**bold** and ~~gone~~\n- one')).toBe('# Title\n**bold** and gone\n- one')
    expect(toDingtalk('```ts\nconst a = 1\n\n  b()\n```\nafter')).toBe('> const a = 1\n>\n>   b()\nafter')
    expect(toDingtalk('| a | b |\n|---|:-:|\n| 1 | 2 |')).toBe('a · b\n1 · 2')
  })

  it('links only to the web for DingTalk, and loads no picture of its own', () => {
    expect(toDingtalk('[run](dtmd://dingtalkclient/sendMessage?content=x) [ok](https://example.com) ![pic](https://example.com/a.png) `[x](javascript:1)`')).toBe(
      'run (dtmd://dingtalkclient/sendMessage?content=x) [ok](https://example.com) [pic](https://example.com/a.png) `[x](javascript:1)`')
  })

  it('cuts a long answer between paragraphs and keeps a code block whole in each piece', () => {
    expect(inPieces('short', 100)).toEqual(['short'])
    const text = `${'a'.repeat(60)}\n\n${'b'.repeat(60)}`
    expect(inPieces(text, 100)).toEqual(['a'.repeat(60), 'b'.repeat(60)])
    const code = inPieces(`\`\`\`\n${'x\n'.repeat(80)}\`\`\``, 100)
    expect(code.length).toBeGreaterThan(1)
    for (const piece of code) {
      expect(piece.length).toBeLessThanOrEqual(100)
      expect((piece.match(/```/g) ?? []).length % 2, piece).toBe(0)
    }
  })

  it('posts no more than the ceiling, whatever the agent wrote', () => {
    const { messages } = channelMessages('slack', 'x'.repeat(MAX_CHANNEL_ANSWER_CHARS + 5000), { home: '/Users/me', roots: [], hide: [] })
    expect(messages.join('').length).toBeLessThan(MAX_CHANNEL_ANSWER_CHARS + 100)
    expect(messages.at(-1)).toContain('回答过长，已截断')
    expect(messages.every((message) => message.length <= 3500)).toBe(true)
  })

  it('reports that it hid something', () => {
    expect(channelMessages('slack', 'key ghp_abcdefghijklmnopqrstuvwxyz0123', { home: '/h', roots: [], hide: [] })).toEqual({ messages: ['key [已隐藏]'], redacted: true })
  })

  it('formats a compact Feishu/Lark execution stats footer with cache hit rate', () => {
    const footer = formatChannelStatsFooter({
      durationMs: 26_763,
      usage: { input: 101_766, output: 1_768 },
      metering: {
        models: [{ model: 'gemini', input: 101_766, output: 1_768, cacheRead: 69_491, cacheWrite: 0, cacheWrite1h: null, costUsd: null }],
        calls: null,
        callsEstimated: false,
        reportedCostUsd: null
      },
      totalTokens: 103_534,
      toolCalls: 5
    })
    expect(footer).toBe('📊 耗时 26.8 秒 · Token 输入 101,766 / 输出 1,768 / 合计 103,534 · 缓存命中 68.3% · 工具调用 5 次')
  })

  it('appends optimization warning when default or custom thresholds are exceeded', () => {
    const overTokens = formatChannelStatsFooter({
      durationMs: 10_000,
      usage: { input: 140_000, output: 15_000 },
      metering: null,
      totalTokens: 155_000,
      toolCalls: 3
    })
    expect(overTokens).toContain('⚠️ 建议优化')

    const customOk = formatChannelStatsFooter({
      durationMs: 70_000,
      usage: { input: 140_000, output: 15_000 },
      metering: null,
      totalTokens: 155_000,
      toolCalls: 25,
      thresholds: { durationSec: 120, totalTokens: 200_000, toolCalls: 30 }
    })
    expect(customOk).not.toContain('⚠️ 建议优化')

    const customExceeded = formatChannelStatsFooter({
      durationMs: 35_000,
      usage: null,
      metering: null,
      totalTokens: null,
      toolCalls: 1,
      thresholds: { durationSec: 30 }
    })
    expect(customExceeded).toBe('📊 耗时 35.0 秒 · 工具调用 1 次\n⚠️ 建议优化：耗时超过 30 秒')
  })

  it('builds a standalone Feishu/Lark execution stats card with green/orange tone', () => {
    const okCard = buildChannelStatsCard({
      durationMs: 22_200,
      usage: { input: 48_363, output: 766 },
      metering: {
        models: [{ model: 'gemini', input: 48_363, output: 766, cacheRead: 21_908, cacheWrite: 0, cacheWrite1h: null, costUsd: null }],
        calls: null,
        callsEstimated: false,
        reportedCostUsd: null
      },
      totalTokens: 49_129,
      toolCalls: 1
    })
    expect(okCard).toEqual({
      title: '✅ 已完成 · 22.2s',
      tone: 'green',
      sections: ['Token 输入 48,363 / 输出 766 / 合计 49,129 · 缓存命中 45.3% · 工具调用 1 次'],
      buttons: []
    })

    const warnCard = buildChannelStatsCard({
      durationMs: 65_000,
      usage: { input: 100, output: 50 },
      metering: null,
      totalTokens: 150,
      toolCalls: 2,
      thresholds: { durationSec: 60 }
    })
    expect(warnCard).toEqual({
      title: '⚠️ 已完成 · 65.0s',
      tone: 'orange',
      sections: ['Token 输入 100 / 输出 50 / 合计 150 · 工具调用 2 次'],
      buttons: [],
      note: '⚠️ 建议优化：耗时超过 60 秒'
    })
  })

  it('builds a single Feishu/Lark reply card with collapsible tool process and context footer', () => {
    const card = buildFeishuReplyCard({
      body: '这条链接复测正常。',
      durationMs: 54_200,
      usage: { input: 100_000, output: 1_500 },
      metering: {
        models: [{ model: 'gemini', input: 100_000, output: 1_500, cacheRead: 98_000, cacheWrite: 0, cacheWrite1h: null, costUsd: null }],
        calls: null,
        callsEstimated: false,
        reportedCostUsd: null
      },
      totalTokens: 101_500,
      toolCalls: 2,
      toolSteps: [
        { name: 'Read', title: 'src/auth.ts', status: 'done' },
        { name: 'Bash', title: 'pnpm test', status: 'done' }
      ],
      context: { used: 117_800, window: 1_000_000 },
      cumulativeUsage: { input: 4_400_000, output: 34_800 }
    })
    expect(card).toMatchObject({
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: {
        elements: [
          { tag: 'markdown', content: '✅ **已完成 · 54.2s**' },
          { tag: 'markdown', content: '这条链接复测正常。' },
          {
            tag: 'collapsible_panel',
            expanded: false,
            header: { title: { tag: 'plain_text', content: '📋 执行过程（2 次工具调用）' } },
            elements: [{ tag: 'markdown', content: '1. **Read** `src/auth.ts` ✓\n2. **Bash** `pnpm test` ✓' }]
          },
          { tag: 'markdown', content: '上下文 117.8K/1M (12%) · 累计 ↑4.4M ↓34.8K · 缓存命中 98%', text_size: 'notation' }
        ]
      }
    })
  })

  it('builds a Feishu approval card with allow/deny callbacks, hides empty {}, and disables buttons on resolve', () => {
    const pending = buildFeishuApprovalCard({
      toolTitle: 'qa-jira-assistant / jira_qa_check_connection',
      detail: '{}',
      approverLabel: 'Bruce宝子',
      allowToken: 'perm:allow:abc',
      denyToken: 'perm:deny:abc'
    }) as { schema: string; config: Record<string, unknown>; body: { elements: Array<Record<string, unknown>> } }
    expect(pending.schema).toBe('2.0')
    expect(pending.config.update_multi).toBe(true)
    expect(pending.body.elements[0]).toEqual({ tag: 'markdown', content: '🔐 **需要 Bruce宝子 确认**' })
    expect(pending.body.elements[1]).toEqual({ tag: 'markdown', content: '**操作**：`qa-jira-assistant / jira_qa_check_connection`' })

    const resolved = buildFeishuApprovalCard({
      toolTitle: 'qa-jira-assistant / jira_qa_check_connection',
      approverLabel: 'Bruce宝子',
      allowToken: 'perm:allow:abc',
      denyToken: 'perm:deny:abc',
      resolved: 'allow'
    }) as { schema: string; body: { elements: Array<Record<string, unknown>> } }
    expect(resolved.body.elements[0]).toEqual({ tag: 'markdown', content: '✅ **已允许执行**' })
    const colSet = resolved.body.elements.find((el) => el.tag === 'column_set') as { columns: Array<{ elements: Array<{ disabled?: boolean }> }> }
    expect(colSet.columns.every((col) => col.elements[0]?.disabled === true)).toBe(true)
  })
})
