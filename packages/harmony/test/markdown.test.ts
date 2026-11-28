import { describe, expect, it } from 'vitest'
import { marked } from 'marked'
import { inline, parseMarkdown, plainText } from '../entry/src/main/ets/model/markdown'

// The HarmonyOS app reads replies' Markdown itself, since marked does not go through the ArkTS
// compiler; what it draws should be what the Android app draws with marked.

const REPLY = `## 手机现在的状态

已全部配置：LSPosed **正常**、HMA *激活*。改了 \`config.json\`，见 [文档](https://example.com/doc)。

1. **换 LSPosed 构建**：上游 1.9.2
2. 保持现状
3. 第三项

- [x] 已完成
- [ ] 没做
  - 子项

> 引用一行
> 第二行

\`\`\`bash
pnpm test
echo done
\`\`\`

| 列 A | 列 B |
| --- | :-: |
| 1 | \`x\` |

---
最后一段，第一行
第二行 https://antumi.app/path。`

describe('the HarmonyOS app\'s Markdown', () => {
  it('reads a reply into the same blocks marked finds', () => {
    const ours = parseMarkdown(REPLY).map((block) => block.kind)
    const theirs = marked.lexer(REPLY, { gfm: true, breaks: true }).filter((token) => token.type !== 'space').map((token) =>
      token.type === 'hr' ? 'rule' : token.type === 'blockquote' ? 'quote' : token.type)
    expect(ours).toEqual(theirs)
  })

  it('keeps headings, lists, quotes, code and tables as marked does', () => {
    const [heading, paragraph, ordered, tasks, quote, code, table, rule, last] = parseMarkdown(REPLY)
    expect(heading).toMatchObject({ kind: 'heading', level: 2 })
    expect(plainText(heading!.runs)).toBe('手机现在的状态')
    expect(paragraph!.runs).toEqual([
      { text: '已全部配置：LSPosed ', bold: false, italic: false, strike: false, code: false, link: null },
      { text: '正常', bold: true, italic: false, strike: false, code: false, link: null },
      { text: '、HMA ', bold: false, italic: false, strike: false, code: false, link: null },
      { text: '激活', bold: false, italic: true, strike: false, code: false, link: null },
      { text: '。改了 ', bold: false, italic: false, strike: false, code: false, link: null },
      { text: 'config.json', bold: false, italic: false, strike: false, code: true, link: null },
      { text: '，见 ', bold: false, italic: false, strike: false, code: false, link: null },
      { text: '文档', bold: false, italic: false, strike: false, code: false, link: 'https://example.com/doc' },
      { text: '。', bold: false, italic: false, strike: false, code: false, link: null }
    ])
    expect(ordered!.items.map((item) => [item.marker, plainText(item.runs)])).toEqual([['1.', '换 LSPosed 构建：上游 1.9.2'], ['2.', '保持现状'], ['3.', '第三项']])
    expect(tasks!.items.map((item) => [item.marker, item.depth, plainText(item.runs)])).toEqual([['☑', 0, '已完成'], ['☐', 0, '没做'], ['◦', 1, '子项']])
    expect(quote!.children.map((child) => plainText(child.runs))).toEqual(['引用一行\n第二行'])
    expect(code).toMatchObject({ kind: 'code', language: 'bash', code: 'pnpm test\necho done' })
    expect(table!.rows.map((row) => row.map(plainText))).toEqual([['列 A', '列 B'], ['1', 'x']])
    expect(table!.rows[1]![1]![0]!.code).toBe(true)
    expect(rule!.kind).toBe('rule')
    expect(plainText(last!.runs)).toBe('最后一段，第一行\n第二行 https://antumi.app/path。')
    expect(last!.runs.find((each) => each.link !== null)?.link).toBe('https://antumi.app/path')
  })

  it('leaves what is not Markdown as it is', () => {
    expect(plainText(inline('snake_case_name and 2 * 3 * 4'))).toBe('snake_case_name and 2 * 3 * 4')
    expect(inline('snake_case_name').every((each) => !each.italic)).toBe(true)
    expect(plainText(inline('**never closed'))).toBe('**never closed')
    expect(plainText(inline('a \\*star\\* &amp; &lt;tag&gt;'))).toBe('a *star* & <tag>')
    expect(parseMarkdown('```\nunclosed fence\nstill code')).toMatchObject([{ kind: 'code', code: 'unclosed fence\nstill code' }])
    expect(parseMarkdown('')).toEqual([])
  })
})
