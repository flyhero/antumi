import { describe, expect, it } from 'vitest'
import { safeMarkdownLink } from './markdown-link'

describe('safeMarkdownLink', () => {
  it('allows http and https URLs with a valid host and normalizes the scheme to lowercase', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['https://example.com', 'https://example.com'],
      ['http://localhost:3000/path?a=1#top', 'http://localhost:3000/path?a=1#top'],
      ['HTTPS://EXAMPLE.COM/Docs', 'https://EXAMPLE.COM/Docs'],
      ['HTTP://example.com:65535/ok', 'http://example.com:65535/ok'],
      ['  https://antumi.app/zh/指南  ', 'https://antumi.app/zh/指南'],
      ['http://127.0.0.1:8080/health', 'http://127.0.0.1:8080/health'],
      ['https://[::1]:8080/path', 'https://[::1]:8080/path'],
      ['https://[::ffff:127.0.0.1]/path', 'https://[::ffff:127.0.0.1]/path'],
      ['https://user:pass@example.com/private', 'https://user:pass@example.com/private']
    ]
    for (const [input, expected] of cases) {
      expect(safeMarkdownLink(input)).toBe(expected)
    }
  })

  it('rejects non-http(s) schemes, relative targets, malformed hosts and parser-ambiguous authorities', () => {
    for (const bad of [
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'java\tscript:alert(1)',
      '&#106;avascript:alert(1)',
      'javascript&#58;alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'ftp://example.com/file',
      'tel:10086',
      'sms:10086',
      'mailto:user@example.com',
      'file:///etc/passwd',
      'intent://scan/#Intent;scheme=zxing;end',
      'content://contacts/people/1',
      'antumi://pair?p=secret',
      'obsidian://open?vault=notes',
      '//evil.example/path',
      './README.md',
      '/etc/passwd',
      'https://',
      'http://',
      'https:///path',
      'https://\\evil.example',
      'https://user:pass\\@evil.example/path',
      'https://example.com:80\\@evil.example/path',
      'https://:8080/path',
      'https://example.com:/path',
      'https://example.com:abc/path',
      'https://example.com:0/path',
      'https://example.com:65536/path',
      'https://a:b:c/path',
      'https://2001:db8::1/path',
      'https://[]/path',
      'https://[not-ipv6]/path',
      'https://[javascript:1]/path',
      'https://[::1[]/path',
      'https://[::1]evil/path',
      'https://[::1]:abc/path',
      'https://[::1]:70000/path',
      'https://user@/path',
      'https://example .com/path',
      'https://example.com/\nfoo',
      'https://example.com/\u0000',
      'https://example.com/\u0085foo'
    ]) {
      expect(safeMarkdownLink(bad)).toBeNull()
    }
  })
})
