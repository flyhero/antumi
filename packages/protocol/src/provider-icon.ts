import { z } from 'zod'
import { isPng, svgProblem } from './icon-image'

// A custom model provider's icon, kept with its settings as a data URL of the checked bytes. PNG and
// SVG only, small enough for the settings file; SVG follows the same rules as a plugin's logo.
export const MAX_PROVIDER_ICON_BYTES = 256 * 1024
export const PROVIDER_ICON_MIME = { png: 'image/png', svg: 'image/svg+xml' } as const
export type ProviderIconFormat = keyof typeof PROVIDER_ICON_MIME
export type ProviderIconProblem = 'empty' | 'too-large' | 'unsupported-format' | 'invalid-content'

const MAX_DATA_URL_LENGTH = 'data:image/svg+xml;base64,'.length + Math.ceil(MAX_PROVIDER_ICON_BYTES / 3) * 4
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

// The header and every chunk inside the bytes, up to IEND: a signature with nothing after it is not
// an icon a browser can draw.
function pngStructureProblem(data: Uint8Array): boolean {
  if (data.byteLength < 33 || ascii(data, 12, 4) !== 'IHDR' || uint32(data, 8) !== 13) return true
  if (uint32(data, 16) === 0 || uint32(data, 20) === 0) return true
  let at = 8
  let ended = false
  while (at + 12 <= data.byteLength) {
    const end = at + 12 + uint32(data, at)
    if (end > data.byteLength) return true
    if (ascii(data, at + 4, 4) === 'IEND') {
      ended = true
      break
    }
    at = end
  }
  return !ended
}

// An SVG file starts as text; binary bytes (a JPEG, say) are an unsupported format, not broken SVG.
function looksLikeMarkup(data: Uint8Array): boolean {
  let at = data.byteLength >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0
  while (at < data.byteLength && (data[at] === 0x20 || data[at] === 0x09 || data[at] === 0x0a || data[at] === 0x0d)) at += 1
  return data[at] === 0x3c
}

// What the bytes say the icon is, or null when they are not an icon this app accepts. The file name
// and MIME type are only hints: a JPEG named as a PNG is refused as a PNG, not silently drawn.
export function providerIconBytesProblem(bytes: Uint8Array, hint: ProviderIconFormat | 'other' | null = null): ProviderIconProblem | null {
  if (bytes.byteLength === 0) return 'empty'
  if (bytes.byteLength > MAX_PROVIDER_ICON_BYTES) return 'too-large'
  if (hint === 'other') return 'unsupported-format'
  if (isPng(bytes)) {
    if (hint === 'svg') return 'invalid-content'
    return pngStructureProblem(bytes) ? 'invalid-content' : null
  }
  if (looksLikeMarkup(bytes)) {
    if (hint === 'png') return 'invalid-content'
    return svgProblem(bytes) ? 'invalid-content' : null
  }
  return hint === 'png' || hint === 'svg' ? 'invalid-content' : 'unsupported-format'
}

export function providerIconFormatOf(bytes: Uint8Array): ProviderIconFormat | null {
  if (isPng(bytes)) return pngStructureProblem(bytes) ? null : 'png'
  return looksLikeMarkup(bytes) && svgProblem(bytes) === null ? 'svg' : null
}

export function providerIconDataUrl(bytes: Uint8Array, format: ProviderIconFormat): string {
  let binary = ''
  const slice = 0x8000
  for (let at = 0; at < bytes.length; at += slice) binary += String.fromCharCode(...bytes.subarray(at, at + slice))
  return `data:${PROVIDER_ICON_MIME[format]};base64,${btoa(binary)}`
}

export function providerIconProblem(icon: string): ProviderIconProblem | null {
  const comma = icon.indexOf(',')
  const header = comma < 0 ? icon : icon.slice(0, comma)
  if (!header.startsWith('data:') || !header.endsWith(';base64')) return 'unsupported-format'
  const mime = header.slice('data:'.length, -';base64'.length)
  const format = mime === PROVIDER_ICON_MIME.png ? 'png' : mime === PROVIDER_ICON_MIME.svg ? 'svg' : null
  if (!format) return 'unsupported-format'
  const body = comma < 0 ? '' : icon.slice(comma + 1)
  if (!body || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return 'invalid-content'
  if (BASE64_SIZE(body) > MAX_PROVIDER_ICON_BYTES) return 'too-large'
  const bytes = decodeBase64(body)
  if (!bytes) return 'invalid-content'
  return providerIconBytesProblem(bytes, format)
}

export const ProviderIcon = z.string().max(MAX_DATA_URL_LENGTH)
  .refine((value) => providerIconProblem(value) === null, { message: 'An icon is a PNG or SVG data URL of at most 256 KiB' })
export type ProviderIcon = z.infer<typeof ProviderIcon>
