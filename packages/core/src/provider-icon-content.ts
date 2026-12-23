import { crc32, inflate } from 'node:zlib'
import { DOMParser } from '@xmldom/xmldom'
import {
  MAX_PROVIDER_ICON_PIXELS, providerIconDecode, providerIconSizeProblem, providerIconSvgDimensionsProblem,
  type ProviderIconProblem
} from '@antumi/protocol'

// The provider icon checks that need to look inside the bytes: PNG chunks are CRC-checked and
// inflated (async, in zlib's thread pool) to the exact scanline size the header promises, and SVG
// is parsed as XML. The shared data URL checks run first; this catches corrupt pixels, bad chunks
// and truncated markup before core writes an icon.

const uint32 = (bytes: Uint8Array, at: number) =>
  ((bytes[at] ?? 0) * 2 ** 24) + (((bytes[at + 1] ?? 0) << 16) | ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0))
const ascii = (bytes: Uint8Array, from: number, length: number) =>
  String.fromCharCode(...bytes.subarray(from, from + length))

const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const PNG_BIT_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16]
}
const ADAM7_PASSES: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]
]

type PngRows = { expected: number; rows: { count: number; bytes: number }[] }

function passSize(size: number, start: number, step: number): number {
  return size > start ? Math.ceil((size - start) / step) : 0
}

function pngRows(width: number, height: number, bitsPerPixel: number, interlace: number): PngRows {
  if (interlace === 0) {
    const bytes = Math.ceil(width * bitsPerPixel / 8)
    return { expected: height * (1 + bytes), rows: [{ count: height, bytes }] }
  }
  const rows: { count: number; bytes: number }[] = []
  let expected = 0
  for (const [xStart, yStart, xStep, yStep] of ADAM7_PASSES) {
    const passWidth = passSize(width, xStart, xStep)
    const passHeight = passSize(height, yStart, yStep)
    if (passWidth === 0 || passHeight === 0) continue
    const bytes = Math.ceil(passWidth * bitsPerPixel / 8)
    rows.push({ count: passHeight, bytes })
    expected += passHeight * (1 + bytes)
  }
  return { expected, rows }
}

function inflateLimited(data: Uint8Array, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    inflate(data, { maxOutputLength: maxBytes }, (error, result) => resolve(error ? null : result))
  })
}

type PngHeader = { width: number; height: number; bitDepth: number; colorType: number; interlace: number; channels: number }

function pngChunksProblem(bytes: Uint8Array): { header: PngHeader; idat: Uint8Array[] } | null {
  if (bytes.byteLength < 33) return null
  let at = 8
  let header: PngHeader | null = null
  let paletteSeen = false
  let paletteEntries = 0
  let idatSeen = false
  let idatEnded = false
  let ended = false
  const idat: Uint8Array[] = []
  while (at + 12 <= bytes.byteLength) {
    const length = uint32(bytes, at)
    if (length > bytes.byteLength - at - 12) return null
    const type = ascii(bytes, at + 4, 4)
    if (!/^[A-Za-z]{4}$/.test(type)) return null
    const dataAt = at + 8
    const end = dataAt + length
    if ((crc32(bytes.subarray(at + 4, end)) >>> 0) !== uint32(bytes, end)) return null
    if (header === null) {
      if (type !== 'IHDR' || length !== 13) return null
      const width = uint32(bytes, dataAt)
      const height = uint32(bytes, dataAt + 4)
      const bitDepth = bytes[dataAt + 8] ?? 0
      const colorType = bytes[dataAt + 9] ?? 0
      const interlace = bytes[dataAt + 12] ?? 0
      const channels = PNG_CHANNELS[colorType]
      if (providerIconSizeProblem(width, height) || channels === undefined || !PNG_BIT_DEPTHS[colorType]?.includes(bitDepth)) return null
      if (bytes[dataAt + 10] !== 0 || bytes[dataAt + 11] !== 0 || (interlace !== 0 && interlace !== 1)) return null
      header = { width, height, bitDepth, colorType, interlace, channels }
    } else if (type === 'IHDR') {
      return null
    } else if (type === 'IDAT') {
      if (idatEnded) return null
      idatSeen = true
      idat.push(bytes.subarray(dataAt, end))
    } else if (type === 'IEND') {
      if (length !== 0) return null
      ended = true
      break
    } else {
      if (idatSeen) idatEnded = true
      if (type === 'PLTE') {
        if (idatSeen || paletteSeen || length < 3 || length > 768 || length % 3 !== 0) return null
        paletteSeen = true
        paletteEntries = length / 3
      }
    }
    at = end + 4
  }
  if (header === null || !idatSeen || !ended) return null
  if (header.colorType === 3 && (!paletteSeen || paletteEntries > 1 << header.bitDepth)) return null
  return { header, idat }
}

async function pngContentProblem(bytes: Uint8Array): Promise<boolean> {
  const chunks = pngChunksProblem(bytes)
  if (chunks === null) return true
  const { header, idat } = chunks
  const rows = pngRows(header.width, header.height, header.channels * header.bitDepth, header.interlace)
  if (rows.expected < 1 || rows.expected > MAX_PROVIDER_ICON_PIXELS * 8 + header.height) return true
  const inflated = await inflateLimited(Buffer.concat(idat), rows.expected + 1)
  if (inflated === null || inflated.length !== rows.expected) return true
  let offset = 0
  for (const row of rows.rows) {
    for (let index = 0; index < row.count; index += 1) {
      if ((inflated[offset] ?? 255) > 4) return true
      offset += 1 + row.bytes
    }
  }
  return offset !== inflated.length
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'

function svgContentProblem(bytes: Uint8Array): boolean {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return true }
  try {
    // xmldom recovers from malformed markup reported as warnings; browsers refuse it, so every
    // report fails the icon.
    const parser = new DOMParser({ onError: () => { throw new Error('invalid SVG XML') } })
    // Parse as plain XML: image/svg+xml mode injects a default SVG namespace onto a root that
    // declares none, while a standalone SVG file must carry the namespace itself.
    const document = parser.parseFromString(text, 'application/xml')
    const root = document.documentElement
    if (root === null || root === undefined || root.nodeName !== 'svg' || root.namespaceURI !== SVG_NAMESPACE) return true
    return providerIconSvgDimensionsProblem(root.getAttribute('width'), root.getAttribute('height'), root.getAttribute('viewBox'))
  } catch {
    return true
  }
}

export async function providerIconContentProblem(icon: string): Promise<ProviderIconProblem | null> {
  const decoded = providerIconDecode(icon)
  if (typeof decoded === 'string') return decoded
  const problem = decoded.format === 'png' ? await pngContentProblem(decoded.bytes) : svgContentProblem(decoded.bytes)
  return problem ? 'invalid-content' : null
}
