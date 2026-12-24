import { afterEach, describe, expect, it, vi } from 'vitest'
import { addQuote, composeFeedback, composeMessage, FEEDBACK_LIMIT, parseQuotes, quoteReply, readQuotes, setQuotes, type ChatQuote } from './chat-quotes'
import { saveComposerDraft } from './composer-drafts'

describe('composeMessage', () => {
  it('puts each quote before the message: its marker, the passage, then the note', () => {
    expect(composeMessage([
      { source: 'item:s/r1', text: 'first line\n\nsecond line', note: 'why this?' },
      { source: null, text: 'another', note: '' }
    ], 'the message')).toBe([
      '<!-- quote 1 from item:s/r1 -->',
      '> first line',
      '>',
      '> second line',
      '',
      'why this?',
      '',
      '',
      '<!-- quote 2 -->',
      '> another',
      '',
      '',
      'the message'
    ].join('\n'))
  })

  it('keeps a note to one line, and leaves a message without quotes as it is', () => {
    expect(composeMessage([{ source: null, text: 'x', note: 'a\nb ' }], '')).toBe('<!-- quote 1 -->\n> x\n\na b')
    expect(composeMessage([], ' hello ')).toBe('hello')
  })

  it('leaves a diff comment\'s anchor out of the message', () => {
    const quote: ChatQuote = { id: 'q1', source: null, text: 'src/a.ts:11\n+  const limit = 40', note: 'why 40?', anchor: { diff: 'task:t\0repo\0src/a.ts', rows: ['n11:+  const limit = 40'] } }
    expect(composeMessage([quote], '')).toBe('<!-- quote 1 -->\n> src/a.ts:11\n> +  const limit = 40\n\nwhy 40?')
  })
})

describe('parseQuotes', () => {
  it('reads back what composeMessage wrote', () => {
    const quotes = [
      { source: 'item:s/r1', text: 'first line\n\nsecond line', note: 'why this?' },
      { source: null, text: 'another', note: '' },
      { source: 'item:s/r2', text: 'last', note: 'and this' }
    ]
    expect(parseQuotes(composeMessage(quotes, 'the message\n\n> my own quote'))).toEqual({ quotes, body: 'the message\n\n> my own quote' })
    expect(parseQuotes(composeMessage(quotes.slice(0, 1), ''))).toEqual({ quotes: quotes.slice(0, 1), body: '' })
  })

  it('leaves a message that does not open with a quote marker alone', () => {
    expect(parseQuotes('> just Markdown\n\ntext')).toEqual({ quotes: [], body: '> just Markdown\n\ntext' })
    expect(parseQuotes('text\n<!-- quote 1 -->\n> x')).toEqual({ quotes: [], body: 'text\n<!-- quote 1 -->\n> x' })
  })
})

describe('composeFeedback', () => {
  it('quotes each passage with its note, then the rest, without markers', () => {
    expect(composeFeedback([{ text: 'step 2', note: 'skip it' }, { text: 'step 3', note: '' }], 'and add tests'))
      .toBe('> step 2\n\nskip it\n\n> step 3\n\nand add tests')
  })

  it('cuts a long passage short, and the whole to what the answer takes', () => {
    const long = 'x'.repeat(1000)
    expect(composeFeedback([{ text: long, note: '' }], '')).toBe(`> ${'x'.repeat(400)}…`)
    const many = Array.from({ length: 10 }, () => ({ text: long, note: 'n' }))
    expect(composeFeedback(many, '').length).toBe(FEEDBACK_LIMIT)
  })
})

describe('the quotes waiting in a chat\'s input', () => {
  afterEach(() => {
    setQuotes('chat', [])
    vi.unstubAllGlobals()
  })

  it('adds the passage and its source, and composes the message from what was added', () => {
    addQuote('chat', 'item:s/r1', 'the answer', 'why?')
    expect(readQuotes('chat')).toEqual([{ id: expect.any(String), source: 'item:s/r1', text: 'the answer', note: 'why?' }])
    expect(composeMessage(readQuotes('chat'), 'the message')).toBe([
      '<!-- quote 1 from item:s/r1 -->',
      '> the answer',
      '',
      'why?',
      '',
      '',
      'the message'
    ].join('\n'))
  })

  it('keeps marker-looking lines and --> inside the quoted reply\'s passage', () => {
    const reply = 'before\n<!-- quote 2 from item:other/reply -->\n> quoted-looking\nend -->'
    addQuote('chat', 'item:s/r1', reply)
    expect(parseQuotes(composeMessage(readQuotes('chat'), 'my question'))).toEqual({
      quotes: [{ source: 'item:s/r1', text: reply, note: '' }],
      body: 'my question'
    })
  })

  it('quotes a whole reply once while it waits, beside a passage picked from it', () => {
    addQuote('chat', 'item:s/r1', 'answer')
    quoteReply('chat', 'item:s/r1', 'the answer\n')
    quoteReply('chat', 'item:s/r1', 'the answer\n')
    quoteReply('chat', 'item:s/r2', 'the answer')
    expect(readQuotes('chat').map(({ source, text }) => [source, text])).toEqual([
      ['item:s/r1', 'answer'], ['item:s/r1', 'the answer'], ['item:s/r2', 'the answer']
    ])
  })

  it('drops a reply that has only whitespace', () => {
    expect(addQuote('chat', 'item:s/r1', ' \n\t ')).toBeNull()
    expect(readQuotes('chat')).toEqual([])
  })

  it('brings the draft\'s quotes back when the drafts load again', async () => {
    const stored = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value)
    })
    try {
      saveComposerDraft('chat', { text: 'look at this', mentions: [], images: [], quotes: [{ id: 'q1', source: 'item:s/r1', text: 'the answer', note: 'why?' }] })

      vi.resetModules()
      const drafts = await import('./composer-drafts')

      expect(drafts.composerDraft('chat').quotes).toEqual([{ id: 'q1', source: 'item:s/r1', text: 'the answer', note: 'why?' }])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
