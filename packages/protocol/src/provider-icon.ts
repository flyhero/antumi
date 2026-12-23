import { z } from 'zod'
import { isPng, svgProblem } from './icon-image'

// A custom model provider's icon, kept with its settings as a data URL of the checked bytes. PNG and
// SVG only, small enough for the settings file; SVG keeps a plugin logo's safety rules.
export const MAX_PROVIDER_ICON_BYTES = 256 * 1024
// Icons are drawn small, not decoded into a full-screen canvas: bound the pixels so a tiny file
// cannot inflate into a huge bitmap in a client or core.
export const MAX_PROVIDER_ICON_SIDE = 4096
export const MAX_PROVIDER_ICON_PIXELS = 4_194_304
export const PROVIDER_ICON_MIME = { png: 'image/png', svg: 'image/svg+xml' } as const
export type ProviderIconFormat = keyof typeof PROVIDER_ICON_MIME
export type ProviderIconProblem = 'empty' | 'too-large' | 'unsupported-format' | 'invalid-content'
export type ProviderIconData = { format: ProviderIconFormat; bytes: Uint8Array }

const MAX_DATA_URL_LENGTH = 'data:image/svg+xml;base64,'.length + Math.ceil(MAX_PROVIDER_ICON_BYTES / 3) * 4
export const MAX_PROVIDER_ICON_DATA_URL_LENGTH = MAX_DATA_URL_LENGTH
const BASE64_SIZE = (value: string) => value.length / 4 * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0)

function decodeBase64(value: string): Uint8Array | null {
  if (!value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return null
  }
}

const uint32 = (bytes: Uint8Array, at: number) =>
  ((bytes[at] ?? 0) * 2 ** 24) + (((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0))
const ascii = (bytes: Uint8Array, from: number, length: number) =>
  String.fromCharCode(...bytes.subarray(from, from + length))

// An SVG file starts as text; binary bytes (a JPEG, say) are an unsupported format, not broken SVG.
function looksLikeMarkup(data: Uint8Array): boolean {
  let at = data.byteLength >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0
  while (at < data.byteLength && (data[at] === 0x20 || data[at] === 0x09 || data[at] === 0x0a || data[at] === 0x0d)) at += 1
  return data[at] === 0x3c
}

export function providerIconSizeProblem(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return true
  if (width > MAX_PROVIDER_ICON_SIDE || height > MAX_PROVIDER_ICON_SIDE) return true
  return width * height > MAX_PROVIDER_ICON_PIXELS
}

// The PNG IHDR size, read before a browser decodes the image so an oversized bitmap is refused
// before it is allocated. Structure and pixels are checked by the decoders that read them.
export function providerIconPngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!isPng(bytes) || bytes.byteLength < 33 || ascii(bytes, 12, 4) !== 'IHDR' || uint32(bytes, 8) !== 13) return null
  const width = uint32(bytes, 16)
  const height = uint32(bytes, 20)
  return providerIconSizeProblem(width, height) ? null : { width, height }
}

function svgDimensionValue(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(raw)
  if (!match) return null
  if (match[2] === '%') return null
  const value = Number(match[1])
  return Number.isFinite(value) ? value : null
}

// The root's own size attributes, read once a parser has handed them over.
export function providerIconSvgDimensionsProblem(widthRaw: string | null | undefined, heightRaw: string | null | undefined, viewBoxRaw: string | null | undefined): boolean {
  const width = svgDimensionValue(widthRaw)
  const height = svgDimensionValue(heightRaw)
  if (width !== null && (width <= 0 || width > MAX_PROVIDER_ICON_SIDE)) return true
  if (height !== null && (height <= 0 || height > MAX_PROVIDER_ICON_SIDE)) return true
  if (width !== null && height !== null && width * height > MAX_PROVIDER_ICON_PIXELS) return true
  if (viewBoxRaw === null || viewBoxRaw === undefined || viewBoxRaw.trim() === '') return false
  const parts = viewBoxRaw.trim().split(/[\s,]+/).map(Number)
  if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) return true
  const boxWidth = parts[2] ?? 0
  const boxHeight = parts[3] ?? 0
  if (boxWidth <= 0 || boxHeight <= 0 || boxWidth > MAX_PROVIDER_ICON_SIDE || boxHeight > MAX_PROVIDER_ICON_SIDE) return true
  return boxWidth * boxHeight > MAX_PROVIDER_ICON_PIXELS
}

// What the bytes say the icon is, or null when they are not an icon this app accepts. The file name
// and MIME type are only hints: a JPEG named as a PNG is refused as a PNG, not silently drawn.
// Full well-formedness and pixel decoding happen where an icon is written (core) or drawn (browser),
// so reading or broadcasting a provider list never decodes an icon.
export function providerIconBytesProblem(bytes: Uint8Array, hint: ProviderIconFormat | 'other' | null = null): ProviderIconProblem | null {
  if (bytes.byteLength === 0) return 'empty'
  if (bytes.byteLength > MAX_PROVIDER_ICON_BYTES) return 'too-large'
  if (hint === 'other') return 'unsupported-format'
  if (isPng(bytes)) {
    if (hint === 'svg') return 'invalid-content'
    return providerIconPngSize(bytes) === null ? 'invalid-content' : null
  }
  if (looksLikeMarkup(bytes)) {
    if (hint === 'png') return 'invalid-content'
    return svgProblem(bytes) ? 'invalid-content' : null
  }
  return hint === 'png' || hint === 'svg' ? 'invalid-content' : 'unsupported-format'
}

export function providerIconFormatOf(bytes: Uint8Array): ProviderIconFormat | null {
  if (isPng(bytes)) return providerIconPngSize(bytes) === null ? null : 'png'
  return looksLikeMarkup(bytes) && svgProblem(bytes) === null ? 'svg' : null
}

export function providerIconDataUrl(bytes: Uint8Array, format: ProviderIconFormat): string {
  let binary = ''
  const slice = 0x8000
  for (let at = 0; at < bytes.length; at += slice) binary += String.fromCharCode(...bytes.subarray(at, at + slice))
  return `data:${PROVIDER_ICON_MIME[format]};base64,${btoa(binary)}`
}

export function providerIconDecode(icon: string): ProviderIconData | ProviderIconProblem {
  const comma = icon.indexOf(',')
  const header = comma < 0 ? icon : icon.slice(0, comma)
  if (!header.startsWith('data:') || !header.endsWith(';base64')) return 'unsupported-format'
  const mime = header.slice('data:'.length, -';base64'.length)
  const format = mime === PROVIDER_ICON_MIME.png ? 'png' : mime === PROVIDER_ICON_MIME.svg ? 'svg' : null
  if (!format) return 'unsupported-format'
  const body = comma < 0 ? '' : icon.slice(comma + 1)
  if (!body) return 'invalid-content'
  // Judge the size before scanning the base64 body, so an oversized icon is refused undecoded.
  if (BASE64_SIZE(body) > MAX_PROVIDER_ICON_BYTES) return 'too-large'
  if (body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return 'invalid-content'
  const bytes = decodeBase64(body)
  if (!bytes) return 'invalid-content'
  const problem = providerIconBytesProblem(bytes, format)
  return problem ?? { format, bytes }
}

// What the data URL itself says: format, encoding, size and SVG safety. Whether the image decodes
// is checked by the platform decoders at the boundary that writes or draws it.
export function providerIconProblem(icon: string): ProviderIconProblem | null {
  const decoded = providerIconDecode(icon)
  return typeof decoded === 'string' ? decoded : null
}

// Over the icon budget, read from the data URL's length before any base64 decoding. A caller that
// must fail one oversized icon on its own checks this first instead of decoding it.
export function providerIconDataUrlTooLarge(icon: string): boolean {
  if (icon.length > MAX_DATA_URL_LENGTH) return true
  const comma = icon.indexOf(',')
  if (comma < 0) return false
  const body = icon.slice(comma + 1)
  return body.length > 0 && BASE64_SIZE(body) > MAX_PROVIDER_ICON_BYTES
}

// Deliberately cheap: providers are parsed on every list read and broadcast, so the shared schema
// only bounds the string and checks its data URL prefix instead of decoding icon bytes.
const PROVIDER_ICON_PREFIX = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]/
export const ProviderIcon = z.string().max(MAX_DATA_URL_LENGTH)
  .regex(PROVIDER_ICON_PREFIX, { message: 'An icon is a PNG or SVG data URL of at most 256 KiB' })
  .refine((value) => (value.length - value.indexOf(',') - 1) % 4 === 0, { message: 'An icon is base64 encoded' })
export type ProviderIcon = z.infer<typeof ProviderIcon>
