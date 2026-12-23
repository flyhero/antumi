// @vitest-environment happy-dom
import { crc32 } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_PROVIDER_ICON_BYTES, providerIconDataUrl } from '@antumi/protocol'
import { setLocale } from './i18n'
import { loadProviderIconFile, providerIconFileHint, providerIconProblemText } from './provider-icon-upload'

const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>')
const PNG_ICON = providerIconDataUrl(PNG, 'png')
const SVG_ICON = providerIconDataUrl(SVG, 'svg')

const file = (bytes: Uint8Array | string, name: string, type = '') => new File([bytes as BlobPart], name, { type })

const decoding = { reject: false, width: 1, height: 1 }

class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  naturalWidth = 0
  naturalHeight = 0
  private source = ''

  set src(value: string) {
    this.source = value
    this.naturalWidth = decoding.width
    this.naturalHeight = decoding.height
  }

  get src(): string { return this.source }

  async decode(): Promise<void> {
    if (decoding.reject) throw new Error('cannot decode')
  }
}

beforeEach(() => {
  setLocale('zh-CN')
  decoding.reject = false
  decoding.width = 1
  decoding.height = 1
})

afterEach(() => vi.unstubAllGlobals())

describe('provider icon file upload', () => {
  it('reads PNG and SVG files into the same data URLs core stores after the browser decodes them', async () => {
    await expect(loadProviderIconFile(file(PNG, 'logo.png', 'image/png'))).resolves.toEqual({ ok: true, icon: PNG_ICON })
    await expect(loadProviderIconFile(file(SVG, 'logo.svg', 'image/svg+xml'))).resolves.toEqual({ ok: true, icon: SVG_ICON })
    // Browsers often leave an SVG's MIME type empty; the content and extension still suffice.
    expect(providerIconFileHint({ name: 'LOGO.SVG', type: '' })).toBe('svg')
    await expect(loadProviderIconFile(file(SVG, 'LOGO.SVG'))).resolves.toEqual({ ok: true, icon: SVG_ICON })
    await expect(loadProviderIconFile(file(PNG, 'logo.PNG', 'image/png'))).resolves.toEqual({ ok: true, icon: PNG_ICON })
  })

  it('refuses oversized files before reading them', async () => {
    let reads = 0
    const large = { name: 'big.png', type: 'image/png', size: MAX_PROVIDER_ICON_BYTES + 1, arrayBuffer: async () => { reads += 1; return PNG.buffer } }
    await expect(loadProviderIconFile(large)).resolves.toEqual({ ok: false, problem: 'too-large' })
    expect(reads).toBe(0)
    // Reading more bytes than the declared size is caught as well.
    const lying = { name: 'big.png', type: 'image/png', size: 10, arrayBuffer: async () => new Uint8Array(MAX_PROVIDER_ICON_BYTES + 1).buffer }
    await expect(loadProviderIconFile(lying)).resolves.toEqual({ ok: false, problem: 'too-large' })
  })

  it('separates unsupported formats, broken contents and read failures', async () => {
    await expect(loadProviderIconFile(file(new Uint8Array(), 'empty.png', 'image/png'))).resolves.toEqual({ ok: false, problem: 'empty' })
    await expect(loadProviderIconFile(file(PNG, 'icon.gif', 'image/gif'))).resolves.toEqual({ ok: false, problem: 'unsupported-format' })
    await expect(loadProviderIconFile(file(Buffer.from('GIF89a'), 'icon.bin'))).resolves.toEqual({ ok: false, problem: 'unsupported-format' })
    await expect(loadProviderIconFile(file('not a png', 'fake.png', 'image/png'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    await expect(loadProviderIconFile(file(PNG, 'fake.svg', 'image/svg+xml'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    await expect(loadProviderIconFile(file(SVG, 'fake.png', 'image/png'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    await expect(loadProviderIconFile(file('<svg><script>alert(1)</script></svg>', 'unsafe.svg', 'image/svg+xml'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    await expect(loadProviderIconFile(file(PNG.subarray(0, 8), 'cut.png', 'image/png'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    await expect(loadProviderIconFile(file('<svg xmlns="http://www.w3.org/2000/svg"><g><path d="M0 0"/>', 'cut.svg', 'image/svg+xml'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    await expect(loadProviderIconFile(file('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5000 5000"/>', 'huge.svg', 'image/svg+xml'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    const huge = Buffer.from(PNG)
    huge.writeUInt32BE(5000, 16)
    huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29)
    await expect(loadProviderIconFile(file(huge, 'wide.png', 'image/png'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    const unreadable = { name: 'gone.png', type: 'image/png', size: 10, arrayBuffer: async () => { throw new Error('gone') } }
    await expect(loadProviderIconFile(unreadable)).resolves.toEqual({ ok: false, problem: 'read-failed' })
  })

  it('refuses a file the browser image decoder cannot display', async () => {
    vi.stubGlobal('Image', FakeImage)
    decoding.reject = true
    const noPixels = Buffer.concat([PNG.subarray(0, 33), PNG.subarray(58)])
    await expect(loadProviderIconFile(file(noPixels, 'empty-pixels.png', 'image/png'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    decoding.reject = false
    decoding.width = 5000
    decoding.height = 1
    await expect(loadProviderIconFile(file(PNG, 'wide.png', 'image/png'))).resolves.toEqual({ ok: false, problem: 'invalid-content' })
    decoding.width = 1
    decoding.height = 1
    await expect(loadProviderIconFile(file(PNG, 'ok.png', 'image/png'))).resolves.toEqual({ ok: true, icon: PNG_ICON })
  })

  it('renders each problem as a distinct localized hint', () => {
    const problems = ['empty', 'too-large', 'unsupported-format', 'invalid-content', 'read-failed'] as const
    const zh = problems.map(providerIconProblemText)
    expect(new Set(zh).size).toBe(problems.length)
    expect(zh[1]).toContain('256 KB')
    setLocale('en')
    const en = problems.map(providerIconProblemText)
    expect(new Set(en).size).toBe(problems.length)
    expect(en[2]).toContain('PNG or SVG')
  })
})
