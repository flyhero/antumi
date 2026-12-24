import { describe, expect, it, vi } from 'vitest'
import { browserName, pastedSignInCode, takeSignInCode } from './sign-in-code'

describe('takeSignInCode', () => {
  it('takes the code out of the address bar and the history', () => {
    const replaceState = vi.fn()
    expect(takeSignInCode({ hash: '#sign-in=ab-_1', pathname: '/', search: '' }, { replaceState })).toBe('ab-_1')
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/')
  })

  it('leaves any other fragment alone', () => {
    const replaceState = vi.fn()
    for (const hash of ['', '#settings', '#sign-in=', '#sign-in=%']) expect(takeSignInCode({ hash, pathname: '/', search: '' }, { replaceState })).toBeNull()
    expect(replaceState).not.toHaveBeenCalled()
  })
})

it('reads a pasted link, fragment or bare code, and nothing else', () => {
  for (const text of ['http://localhost:7840/#sign-in=abc_-9', ' https://antumi.example.com/#sign-in=abc_-9\n', '#sign-in=abc_-9', 'abc_-9']) expect(pastedSignInCode(text)).toBe('abc_-9')
  for (const text of ['', '  ', 'http://localhost:7840/', 'http://localhost:7840/#other', 'two words']) expect(pastedSignInCode(text)).toBeNull()
})

it('names a browser by what it is rather than what it claims to be like', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36'
  expect(browserName(mac)).toBe('Chrome · macOS')
  expect(browserName(`${mac.replace('Macintosh; Intel Mac OS X 10_15_7', 'Windows NT 10.0; Win64; x64')} Edg/146.0.0.0`)).toBe('Edge · Windows')
  expect(browserName('Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0')).toBe('Firefox · Linux')
  expect(browserName('')).toBe('Browser')
})
