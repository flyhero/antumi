import { describe, expect, it } from 'vitest'
import type { ChatItem } from '@antumi/protocol'
import { chatBlocks } from './chat-state'
import { messageInView, replyExcerpt } from './sent-messages'

const user = (id: string): ChatItem => ({ kind: 'user', id, stageId: 's', revision: 0, at: 1, text: id, images: [] })
const said = (id: string, text: string): ChatItem => ({ kind: 'assistant', id, stageId: 's', revision: 0, at: 1, text, streaming: false })

describe('replyExcerpt', () => {
  const blocks = chatBlocks([user('a'), said('1', 'Let me look.'), said('2', '## Done\n\n- Moved **the list** to [the edge](x.md)\n```ts\ncode()\n```'), user('b')].map((item) => ({ kind: 'item', item })))
  const sent = blocks.filter((block) => block.kind === 'entry' && block.entry.kind === 'item' && block.entry.item.kind === 'user').map((block) => ({ key: block.key, text: '' }))

  it('reads the last thing said before the next message, without its Markdown', () => {
    expect(replyExcerpt(blocks, sent[0]?.key ?? '', sent)).toBe('Done Moved the list to the edge code()')
  })

  it('is empty for a message not answered yet, or no longer there', () => {
    expect(replyExcerpt(blocks, sent[1]?.key ?? '', sent)).toBe('')
    expect(replyExcerpt(blocks, 'gone', sent)).toBe('')
  })
})

describe('messageInView', () => {
  const tops = [0, 500, 1200]
  it('is the last message to have reached the top', () => {
    expect(messageInView(tops, { top: 0, height: 400, content: 2000 }, 40)).toBe(0)
    expect(messageInView(tops, { top: 492, height: 400, content: 2000 }, 40)).toBe(1)
    expect(messageInView(tops, { top: 1100, height: 400, content: 2000 }, 40)).toBe(1)
  })
  it('is the last of all at the end of the chat, and the first above them all', () => {
    expect(messageInView(tops, { top: 900, height: 400, content: 1310 }, 40)).toBe(2)
    expect(messageInView([300, 900], { top: 0, height: 200, content: 2000 }, 40)).toBe(0)
  })
})
