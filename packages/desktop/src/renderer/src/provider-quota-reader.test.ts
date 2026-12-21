import { describe, expect, it } from 'vitest'
import { EXTERNAL_QUOTA_ARG_MAX, EXTERNAL_QUOTA_ARGS_MAX, EXTERNAL_QUOTA_COMMAND_MAX } from '@antumi/protocol'
import { formatQuotaReaderArgs, parseQuotaReaderArgs, quotaReaderProblems } from './provider-quota-reader'

describe('external quota reader arguments', () => {
  it('keeps one argument per line verbatim, without shell splitting or quoting', () => {
    expect(parseQuotaReaderArgs('--profile\r\nname with spaces\n"quoted"\r\n\n')).toEqual(['--profile', 'name with spaces', '"quoted"'])
    expect(parseQuotaReaderArgs('')).toEqual([])
    expect(parseQuotaReaderArgs('a\n\nb')).toEqual(['a', 'b'])
    expect(formatQuotaReaderArgs(['--profile', 'name with spaces'])).toBe('--profile\nname with spaces')
  })

  it('round-trips the form text core stores and refuses arguments a line cannot represent', () => {
    const args = ['--profile', 'a b', '$HOME; echo not-run', 'tab\tand space']
    expect(parseQuotaReaderArgs(formatQuotaReaderArgs(args))).toEqual(args)
    for (const unsupported of [[''], ['a\nb'], ['a\rb'], ['a\0b']]) {
      expect(() => formatQuotaReaderArgs(unsupported)).toThrow('quota-reader-args-not-representable')
    }
  })

  it('reports a missing or oversized program and argument list', () => {
    expect(quotaReaderProblems('', '')).toEqual({ command: true, args: false })
    expect(quotaReaderProblems('   ', '')).toEqual({ command: true, args: false })
    expect(quotaReaderProblems('q\0x', '')).toEqual({ command: true, args: false })
    expect(quotaReaderProblems('q'.repeat(EXTERNAL_QUOTA_COMMAND_MAX + 1), '')).toEqual({ command: true, args: false })
    expect(quotaReaderProblems(' /usr/bin/q ', '')).toEqual({ command: false, args: false })
    expect(quotaReaderProblems('/usr/bin/q', Array.from({ length: EXTERNAL_QUOTA_ARGS_MAX + 1 }, () => 'a').join('\n'))).toEqual({ command: false, args: true })
    expect(quotaReaderProblems('/usr/bin/q', 'a'.repeat(EXTERNAL_QUOTA_ARG_MAX + 1))).toEqual({ command: false, args: true })
    expect(quotaReaderProblems('/usr/bin/q', 'ok\0bad')).toEqual({ command: false, args: true })
    expect(quotaReaderProblems('/usr/bin/q', '--profile\nname with spaces')).toEqual({ command: false, args: false })
  })
})
