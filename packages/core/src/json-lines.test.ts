import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { jsonLines, rewritten } from './json-lines'

describe('newline-delimited JSON', () => {
  it('ends a line at a newline alone, wherever the chunks are cut', async () => {
    const bytes = Buffer.from('{"a":"x\u2028中"}\r\n\n{"b":1}\n{"c":2}')
    const lines: string[] = []
    for await (const line of jsonLines(Readable.from([...bytes].map((byte) => Buffer.from([byte])), { objectMode: false }))) lines.push(line)
    expect(lines).toEqual(['{"a":"x\u2028中"}', '{"b":1}', '{"c":2}'])
  })

  it('writes a line anew with its numbers as they were and a repeated key once', () => {
    expect(rewritten('{"method":"ping", "method":"tools/call","params":{"id":12345678901234567890,"_meta":{"a":1}}}'))
      .toBe('{"method":"tools/call","params":{"id":12345678901234567890,"_meta":{"a":1}}}')
    expect(rewritten('{"params":{"rate":1.0,"_meta":{"a":1}}}', { a: 1, progressToken: 't' })).toBe('{"params":{"rate":1.0,"_meta":{"a":1,"progressToken":"t"}}}')
  })
})
