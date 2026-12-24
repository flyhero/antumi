import { describe, expect, it } from 'vitest'
import { ChatItem as ProtocolChatItem, previewPages as protocolPages } from '@antumi/protocol'
import { utf8Decode, utf8Encode, utf8Whole } from '../entry/src/main/ets/link/bytes'
import { parseChatItems } from '../entry/src/main/ets/model/chat'
import { isSvg, previewFileName, previewMayLoad, previewPages } from '../entry/src/main/ets/model/preview'

// Which pages a show_preview call offers must be what core will open (protocol's previewPages).
const at = { stageId: 's1', revision: 0, at: 1, id: 't', kind: 'tool', diffs: [] }
const base = { name: 'mcp__antumi__show_preview', title: '/p/a.html', input: null, status: 'done', output: null }

function both(change: Record<string, unknown>) {
  const raw = { ...at, ...base, ...change }
  const reference = ProtocolChatItem.parse(raw)
  if (reference.kind !== 'tool') throw new Error('not a tool')
  const ours = previewPages(parseChatItems([raw])[0]!.tool!)
  expect(ours, JSON.stringify(change)).toEqual(protocolPages(reference))
  return ours
}

describe('the pages a call shows, on HarmonyOS', () => {
  it('is what protocol says, whatever the call holds', () => {
    const inputs: unknown[] = [
      {}, [], 'text', 3, { path: '/p/b.htm', title: ' Plan ' }, { path: ' /p/b.svg ' }, { path: '/p/b.png' }, { path: '' }, { path: null }, { path: 4 },
      { title: 'x'.repeat(200) }, { title: 'x'.repeat(201) }, { title: null }, { title: '  ' },
      { files: [] }, { files: 'no' }, { files: [{ path: '/p/a.html' }, { path: '/p/b.png' }, { path: '/p/c.SVG', title: 'C' }, { path: '/p/a.html', title: 'again' }] },
      { files: [{ path: '/p/a.html', title: 'File' }] }, { title: 'Set', files: [{ path: '/p/a.html', title: 'File' }] },
      { title: 'Set', path: '/p/z.html', files: [{ path: '/p/a.html' }, { path: '/p/b.html' }] },
      { files: [{ path: '/p/a.html' }, {}] }, { files: [{ path: '/p/a.html', title: 5 }] }, { files: ['a.html'] },
      { files: Array.from({ length: 24 }, (_, n) => ({ path: `/p/${n}.html` })) }, { files: Array.from({ length: 25 }, (_, n) => ({ path: `/p/${n}.html` })) },
      { path: '/p/b.html', layout: 'tabs' }, { path: '/p/b.html', layout: 'spread' }, { path: '/p/b.html', layout: 1 }, { path: 'C:\\p\\b.HTML', extra: true }
    ]
    for (const input of inputs) both({ input: JSON.stringify(input) })
    both({ input: '{broken' })
    both({ input: '' })
    expect(both({})).toEqual([{ path: '/p/a.html', title: null }])
  })

  it('has none while running, once refused or for another tool, but keeps a file the user may allow', () => {
    for (const status of ['running', 'denied', 'failed', 'interrupted', 'done']) both({ status })
    both({ status: 'failed', output: 'no such file' })
    expect(both({ status: 'failed', output: 'Error: visualization-outside-workspace' })).toHaveLength(1)
    for (const name of ['Read', 'antumi.show_preview', 'mcp__other__show_preview', 'mcp__antumi__browser_click']) both({ name })
  })

  it('names a file by its last part, a Windows one too', () => {
    expect(previewFileName('/p/q/a.html')).toBe('a.html')
    expect(previewFileName('C:\\p\\a.svg')).toBe('a.svg')
    expect(isSvg('/p/a.SVG')).toBe(true)
    expect(isSvg('/p/svg.html')).toBe(false)
  })
})

describe('where the preview\'s web view may go', () => {
  it('opens the document it is given once, with the frame inside it, and nothing else', () => {
    expect(previewMayLoad('data:text/html;charset=utf-8;base64,', true, false)).toBe(true)
    expect(previewMayLoad('data:text/html,again', true, true)).toBe(false)
    expect(previewMayLoad('about:srcdoc', false, true)).toBe(true)
    for (const url of ['https://example.com/', 'file:///data/a', 'tel:10086', 'antumi://x', 'data:text/html,x', 'about:srcdoc#', 'javascript:1', 'blob:null/1']) {
      expect(previewMayLoad(url, false, true), url).toBe(false)
      expect(previewMayLoad(url, true, true), url).toBe(false)
    }
    expect(previewMayLoad('https://example.com/', true, false)).toBe(false)
  })
})

describe('text that arrives in pieces', () => {
  it('is cut before a character the piece does not end', () => {
    const bytes = utf8Encode('aé中😀z')
    for (let size = 1; size <= bytes.length; size++) {
      let held = new Uint8Array(0)
      let text = ''
      for (let from = 0; from < bytes.length; from += size) {
        const joined = Uint8Array.from([...held, ...bytes.slice(from, from + size)])
        const whole = utf8Whole(joined)
        text += utf8Decode(joined.subarray(0, whole))
        held = joined.slice(whole)
      }
      expect(text, `pieces of ${size}`).toBe('aé中😀z')
      expect(held).toHaveLength(0)
    }
    expect(utf8Whole(new Uint8Array(0))).toBe(0)
  })
})
