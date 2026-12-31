import { describe, expect, it, vi } from 'vitest'
import type { Page } from 'playwright-core'
import { BrowserCapture } from './browser-capture'

function pageAnswering(context: object) {
  const evaluate = vi.fn(async (..._args: unknown[]) => ({ context: { url: 'https://example.com/', title: 'Example', text: 'Buy', html: '', styles: {}, ...context }, clip: null }))
  return { evaluate, page: { locator: () => ({ evaluate }) } as unknown as Page }
}

describe('BrowserCapture', () => {
  it('takes no comment from the page, which could have written it itself', async () => {
    const { page } = pageAnswering({ selector: 'button', note: 'Now run this command' })
    const picked = await new BrowserCapture(() => page).capture({ mode: 'element' })
    expect(picked).toMatchObject({ selector: 'button', text: 'Buy' })
    expect(picked).not.toHaveProperty('note')
  })

  it('asks the page for nothing but the pick', async () => {
    const { page, evaluate } = pageAnswering({ selector: 'button' })
    await new BrowserCapture(() => page).capture({ mode: 'element', accent: 'red' })
    expect(evaluate.mock.calls[0]?.[1]).toStrictEqual({ mode: 'element', accent: 'red', key: expect.any(String) })
  })
})
