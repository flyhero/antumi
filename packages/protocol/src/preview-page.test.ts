import { describe, expect, it } from 'vitest'
import { previewPages, previewRefused } from './preview-page'

type Call = Parameters<typeof previewPages>[0]
const call = (extra: Partial<Call>): Call => ({ name: 'mcp__antumi__show_preview', title: '/p/a.html', input: null, output: null, status: 'done', ...extra })

describe('the pages a call shows', () => {
  it('lists pages and SVGs once each, and leaves pictures to the chat', () => {
    const input = JSON.stringify({ files: [{ path: '/p/a.html', title: 'A' }, { path: '/p/b.png' }, { path: '/p/c.SVG' }, { path: '/p/a.html' }] })
    expect(previewPages(call({ input }))).toEqual([{ path: '/p/a.html', title: 'A' }, { path: '/p/c.SVG', title: null }])
  })

  it('names a single file by the call', () => {
    expect(previewPages(call({ input: JSON.stringify({ path: '/p/a.htm', title: 'Plan' }) }))).toEqual([{ path: '/p/a.htm', title: 'Plan' }])
    expect(previewPages(call({}))).toEqual([{ path: '/p/a.html', title: null }])
  })

  it('has none while running, once refused, or for another tool', () => {
    expect(previewPages(call({ status: 'running' }))).toEqual([])
    expect(previewPages(call({ status: 'denied' }))).toEqual([])
    expect(previewPages(call({ status: 'failed', output: 'no such file' }))).toEqual([])
    expect(previewPages(call({ name: 'Read' }))).toEqual([])
  })

  it('keeps a file the user may still allow', () => {
    const outside: Partial<Call> & Pick<Call, 'status' | 'output'> = { status: 'failed', output: 'Error: visualization-outside-workspace' }
    expect(previewRefused(outside)).toBe(false)
    expect(previewPages(call(outside))).toHaveLength(1)
  })
})
