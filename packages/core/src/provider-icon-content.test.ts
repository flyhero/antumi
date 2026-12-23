import { crc32, deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { MAX_PROVIDER_ICON_BYTES, providerIconDataUrl } from '@antumi/protocol'
import { providerIconContentProblem } from './provider-icon-content'

// Two distinct 1×1 PNGs (red and blue), both accepted by real PNG decoders.
const RED = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
const BLUE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==', 'base64')
const PNG = RED
const SVG = Buffer.from('﻿<?xml version="1.0" encoding="UTF-8"?>\n<!-- mark -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient><style><![CDATA[ .mark { fill: url(#g); } ]]></style></defs><g><path class="mark" d="M0 0h24v24H0z"/></g></svg>')
const icon = (mime: 'image/png' | 'image/svg+xml', bytes: Uint8Array) => providerIconDataUrl(bytes, mime === 'image/png' ? 'png' : 'svg')

function pngWithIdat(compressed: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + compressed.length)
  chunk.writeUInt32BE(compressed.length, 0)
  chunk.write('IDAT', 4, 'latin1')
  compressed.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + compressed.length)), 8 + compressed.length)
  return Buffer.concat([PNG.subarray(0, 33), chunk, PNG.subarray(58)])
}

describe('provider icon content validation', () => {
  it('accepts real PNG and SVG documents, including a brand SVG with a BOM, comments and CDATA', async () => {
    await expect(providerIconContentProblem(icon('image/png', RED))).resolves.toBeNull()
    await expect(providerIconContentProblem(icon('image/png', BLUE))).resolves.toBeNull()
    await expect(providerIconContentProblem(icon('image/svg+xml', SVG))).resolves.toBeNull()
    const largest = Buffer.concat([PNG, Buffer.alloc(MAX_PROVIDER_ICON_BYTES - PNG.length)])
    await expect(providerIconContentProblem(icon('image/png', largest))).resolves.toBeNull()
  })

  it('reports the shared data URL problem before reading the bytes', async () => {
    await expect(providerIconContentProblem('data:image/gif;base64,R0lGODlh')).resolves.toBe('unsupported-format')
    await expect(providerIconContentProblem('data:image/png;base64,')).resolves.toBe('invalid-content')
    await expect(providerIconContentProblem(icon('image/png', Buffer.concat([PNG, Buffer.alloc(MAX_PROVIDER_ICON_BYTES)])))).resolves.toBe('too-large')
    await expect(providerIconContentProblem(icon('image/svg+xml', Buffer.from('<svg><script>alert(1)</script></svg>')))).resolves.toBe('invalid-content')
  })

  it('refuses PNGs whose pixels are missing, corrupt, wrongly filtered or too large', async () => {
    const noPixels = Buffer.concat([PNG.subarray(0, 33), PNG.subarray(58)])
    const corruptCrc = Buffer.from(PNG)
    corruptCrc[45] = (corruptCrc[45] ?? 0) ^ 0xff
    const badFilter = pngWithIdat(deflateSync(Buffer.from([5, 0, 0, 0, 0])))
    const wrongSize = pngWithIdat(deflateSync(Buffer.from([0, 0, 0, 0])))
    const badZlib = pngWithIdat(Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff]))
    const huge = Buffer.from(PNG)
    huge.writeUInt32BE(5000, 16)
    huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29)
    for (const bytes of [noPixels, corruptCrc, badFilter, wrongSize, badZlib, huge]) {
      await expect(providerIconContentProblem(icon('image/png', bytes))).resolves.toBe('invalid-content')
    }
  })

  it('refuses truncated or malformed SVG markup and oversized dimensions', async () => {
    const bad = [
      '<svg xmlns="http://www.w3.org/2000/svg">',
      '<svg xmlns="http://www.w3.org/2000/svg"><g><path d="M0 0"/></g>',
      '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>junk',
      '<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="24"/>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5000 5000"/>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 24"/>',
      '<svg xmlns="http://www.w3.org/2000/svg" width=24 height=24><path d="M0 0"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect x=1/></svg>',
      '<svg xmlns="http://www.w3.org/1999/xhtml" viewBox="0 0 24 24"/>',
      '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>',
      '<svg xmlns="" viewBox="0 0 24 24"/>'
    ]
    for (const text of bad) {
      await expect(providerIconContentProblem(icon('image/svg+xml', Buffer.from(text)))).resolves.toBe('invalid-content')
    }
  })
})
