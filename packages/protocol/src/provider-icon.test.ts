import { crc32 } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { ModelProvider, ModelProviderInput } from './model-provider'
import {
  MAX_PROVIDER_ICON_BYTES, ProviderIcon,
  providerIconBytesProblem, providerIconDataUrl, providerIconDataUrlTooLarge, providerIconFormatOf, providerIconProblem, providerIconSvgDimensionsProblem
} from './provider-icon'

// A 1×1 PNG and a small brand mark with a BOM, declaration, comment and internal gradient reference.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const SVG = Buffer.from('﻿<?xml version="1.0" encoding="UTF-8"?>\n<!-- mark -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient></defs><path fill="url(#g)" d="M0 0h24v24H0z"/></svg>')
const pngIcon = `data:image/png;base64,${PNG.toString('base64')}`
const svgIcon = `data:image/svg+xml;base64,${SVG.toString('base64')}`
const svg = (body: string, attributes = '') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"${attributes}>${body}</svg>`)
const dataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`

describe('provider icon validation', () => {
  it('accepts PNG and SVG data URLs, including at the byte limit', () => {
    expect(providerIconProblem(pngIcon)).toBeNull()
    expect(providerIconProblem(svgIcon)).toBeNull()
    expect(ProviderIcon.parse(pngIcon)).toBe(pngIcon)
    expect(ProviderIcon.parse(svgIcon)).toBe(svgIcon)
    const largest = Buffer.concat([PNG, Buffer.alloc(MAX_PROVIDER_ICON_BYTES - PNG.length)])
    expect(providerIconProblem(dataUrl('image/png', largest))).toBeNull()
    expect(providerIconProblem(dataUrl('image/png', Buffer.concat([largest, Buffer.from([0])])))).toBe('too-large')
  })

  it('judges the data URL size before decoding, using both its length and the base64 byte count', () => {
    const largest = Buffer.concat([PNG, Buffer.alloc(MAX_PROVIDER_ICON_BYTES - PNG.length)])
    expect(providerIconDataUrlTooLarge(dataUrl('image/png', largest))).toBe(false)
    expect(providerIconDataUrlTooLarge(dataUrl('image/png', Buffer.concat([largest, Buffer.from([0])])))).toBe(true)
    // This PNG's URL is shorter than an SVG's maximum length but its bytes still exceed the limit.
    const overBytes = dataUrl('image/png', Buffer.concat([PNG, Buffer.alloc(MAX_PROVIDER_ICON_BYTES - PNG.length + 1)]))
    expect(overBytes.length).toBeLessThan('data:image/svg+xml;base64,'.length + Math.ceil(MAX_PROVIDER_ICON_BYTES / 3) * 4)
    expect(providerIconDataUrlTooLarge(overBytes)).toBe(true)
    expect(providerIconDataUrlTooLarge(pngIcon)).toBe(false)
  })

  it('refuses other formats, malformed base64 and empty files in the shared checks', () => {
    for (const icon of ['data:image/gif;base64,R0lGODlh', 'data:text/html;base64,PHNjcmlwdD4=', 'https://example.com/logo.png', 'data:image/png,<svg/>', 'data:image/png;base64,', 'data:image/png;base64,abc', 'data:image/png;base64,!!!!']) {
      expect(providerIconProblem(icon)).not.toBeNull()
      expect(ProviderIcon.safeParse(icon).success).toBe(false)
    }
    expect(providerIconProblem('data:image/gif;base64,R0lGODlh')).toBe('unsupported-format')
    expect(providerIconProblem('data:image/png;base64,')).toBe('invalid-content')
    expect(providerIconBytesProblem(new Uint8Array())).toBe('empty')
    expect(providerIconBytesProblem(new Uint8Array(MAX_PROVIDER_ICON_BYTES + 1))).toBe('too-large')
  })

  it('checks the bytes against their declared type and reads the PNG size from the header', () => {
    expect(providerIconProblem(`data:image/png;base64,${SVG.toString('base64')}`)).toBe('invalid-content')
    expect(providerIconProblem(`data:image/svg+xml;base64,${PNG.toString('base64')}`)).toBe('invalid-content')
    expect(providerIconProblem(dataUrl('image/png', Buffer.from('hello')))).toBe('invalid-content')
    expect(providerIconProblem(dataUrl('image/png', PNG.subarray(0, 8)))).toBe('invalid-content')
    expect(providerIconProblem(dataUrl('image/svg+xml', Buffer.from('hello')))).toBe('invalid-content')
    expect(providerIconProblem(dataUrl('image/svg+xml', Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xff, 0xfe, 0x3e])))).toBe('invalid-content')
    // A header over the pixel cap is refused before any decoder allocates the bitmap.
    const huge = Buffer.from(PNG)
    huge.writeUInt32BE(5000, 16)
    huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29)
    expect(providerIconProblem(dataUrl('image/png', huge))).toBe('invalid-content')
  })

  it('leaves full XML and pixel decoding to the boundary that writes or draws the icon', () => {
    // Reading providers must not decode every icon: the shared shape check only bounds and prefixes.
    const truncatedSvg = dataUrl('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g><path d="M0 0"/>'))
    expect(ProviderIcon.safeParse(truncatedSvg).success).toBe(true)
    expect(providerIconProblem(truncatedSvg)).toBeNull()
    const noPixels = dataUrl('image/png', Buffer.concat([PNG.subarray(0, 33), PNG.subarray(58)]))
    expect(ProviderIcon.safeParse(noPixels).success).toBe(true)
    expect(providerIconProblem(noPixels)).toBeNull()
  })

  it('bounds the SVG root dimensions once a parser has read them', () => {
    expect(providerIconSvgDimensionsProblem('5000', '24', null)).toBe(true)
    expect(providerIconSvgDimensionsProblem('24', '24', '0 0 5000 5000')).toBe(true)
    expect(providerIconSvgDimensionsProblem('24px', '24px', '0,0,24,24')).toBe(false)
    expect(providerIconSvgDimensionsProblem(null, null, null)).toBe(false)
  })

  it.each([
    ['a script', svg('<script>alert(1)</script>')],
    ['an event handler', svg('<path d="M0 0"/>', ' onload="alert(1)"')],
    ['a foreign object', svg('<foreignObject><div>x</div></foreignObject>')],
    ['an image', svg('<image href="#a"/>')],
    ['a remote href', svg('<a href="https://example.com"><rect/></a>')],
    ['a remote url()', svg('<rect style="fill:url(https://example.com/x)"/>')],
    ['a doctype', Buffer.from('<!DOCTYPE svg><svg/>')],
    ['another root', Buffer.from('<html><svg/></html>')]
  ])('refuses an SVG with %s', (_label, bytes) => {
    expect(providerIconProblem(dataUrl('image/svg+xml', bytes))).toBe('invalid-content')
  })

  it('tells an unsupported image apart from a broken one when hinting from a file', () => {
    const gif = Buffer.from('GIF89a')
    expect(providerIconBytesProblem(gif)).toBe('unsupported-format')
    expect(providerIconBytesProblem(gif, 'other')).toBe('unsupported-format')
    expect(providerIconBytesProblem(PNG, 'svg')).toBe('invalid-content')
    expect(providerIconBytesProblem(SVG, 'png')).toBe('invalid-content')
    expect(providerIconBytesProblem(SVG)).toBeNull()
    expect(providerIconBytesProblem(PNG)).toBeNull()
    expect(providerIconFormatOf(PNG)).toBe('png')
    expect(providerIconFormatOf(SVG)).toBe('svg')
    expect(providerIconFormatOf(gif)).toBeNull()
    expect(providerIconDataUrl(PNG, 'png')).toBe(pngIcon)
    expect(providerIconDataUrl(SVG, 'svg')).toBe(svgIcon)
  })

  it('keeps the field optional on providers and their edits, with null meaning remove', () => {
    const provider = {
      id: 'p1', name: 'P', preset: 'custom', anthropic: null, openai: { chatUrl: 'https://a.example.com/v1', responsesUrl: null },
      models: [{ id: 'm', label: null, contextWindow: null, maxOutput: null, efforts: [] }],
      defaultModel: 'm', smallModel: 'm', agents: ['claude'], hasKey: true, revision: 1, createdAt: 0, updatedAt: 0
    }
    expect(ModelProvider.parse(provider).icon).toBeUndefined()
    expect(ModelProvider.parse({ ...provider, icon: svgIcon }).icon).toBe(svgIcon)
    expect(ModelProvider.safeParse({ ...provider, icon: 'bad' }).success).toBe(false)
    const input = { id: null, name: 'P', preset: 'custom', models: provider.models, defaultModel: 'm', smallModel: 'm', agents: ['claude'], apiKey: 'sk-1' }
    expect(ModelProviderInput.parse(input).icon).toBeUndefined()
    expect(ModelProviderInput.parse({ ...input, icon: null }).icon).toBeNull()
    expect(ModelProviderInput.parse({ ...input, icon: pngIcon }).icon).toBe(pngIcon)
    expect(ModelProviderInput.safeParse({ ...input, icon: 'data:image/gif;base64,R0lGODlh' }).success).toBe(false)
  })
})
