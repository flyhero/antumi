import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyImageOnly } from './image-copy'

const src = "antumi-preview://local/Users/me/it's.png?v=1&w=2"
const markup = '<img src="antumi-preview://local/Users/me/it&#39;s.png?v=1&amp;w=2"/>'
const png = new Blob(['pixels'], { type: 'image/png' })

const holding = (html: string) => [{ types: ['text/html', 'image/png'], getType: async (type: string) => type === 'image/png' ? png : new Blob([html]) }]

describe('copying an image', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('leaves only the pixels once the copy lands', async () => {
    let held = holding('<img src="https://example.com/before.png"/>')
    const keep = vi.fn(async () => {})
    const done = copyImageOnly(src, () => { setTimeout(() => { held = holding(markup) }, 300) }, { read: async () => held, keep })
    await vi.advanceTimersByTimeAsync(250)
    expect(keep).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(200)
    expect(await done).toBe(true)
    expect(keep).toHaveBeenCalledExactlyOnceWith(png)
  })

  it('leaves the clipboard alone when the copy never lands', async () => {
    const keep = vi.fn(async () => {})
    const done = copyImageOnly(src, () => {}, { read: async () => holding('<p>kept</p>'), keep })
    await vi.advanceTimersByTimeAsync(6000)
    expect(await done).toBe(false)
    expect(keep).not.toHaveBeenCalled()
  })

  it('tries again while another program holds the clipboard', async () => {
    const read = vi.fn(async () => holding(markup)).mockRejectedValueOnce(new Error('busy'))
    const keep = vi.fn(async () => {})
    const done = copyImageOnly(src, () => {}, { read, keep })
    await vi.advanceTimersByTimeAsync(200)
    expect(await done).toBe(true)
    expect(keep).toHaveBeenCalledOnce()
  })
})
