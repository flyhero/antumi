import {
  MAX_PROVIDER_ICON_BYTES, providerIconBytesProblem, providerIconDataUrl, providerIconFormatOf,
  providerIconSizeProblem, providerIconSvgDimensionsProblem, type ProviderIconFormat, type ProviderIconProblem
} from '@antumi/protocol'
import { t } from './i18n'

export type ProviderIconUploadProblem = ProviderIconProblem | 'read-failed'
export type ProviderIconUploadResult = { ok: true; icon: string } | { ok: false; problem: ProviderIconUploadProblem }

const OTHER_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'avif', 'tif', 'tiff', 'heic', 'heif'])
const DECODE_TIMEOUT_MS = 5000

// The browser's XML parser rejects truncated or malformed SVG before it is offered to the decoder,
// and reads the root's dimensions so a huge viewBox is refused before it can be drawn.
function svgMarkupProblem(bytes: Uint8Array): boolean {
  if (typeof DOMParser !== 'function') return false
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return true }
  let document: Document
  try { document = new DOMParser().parseFromString(text, 'image/svg+xml') } catch { return true }
  if (document.getElementsByTagName('parsererror').length > 0) return true
  const root = document.documentElement
  if (!root || root.localName !== 'svg') return true
  return providerIconSvgDimensionsProblem(root.getAttribute('width'), root.getAttribute('height'), root.getAttribute('viewBox'))
}

// The browser's own image decoder is the final word that the file will actually draw. Dimensions
// are capped before and after decoding so a small compressed image cannot become a huge bitmap.
function providerIconDisplayable(icon: string): Promise<boolean> {
  if (typeof Image !== 'function') return Promise.resolve(false)
  return new Promise((resolve) => {
    const image = new Image()
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      image.onload = null
      image.onerror = null
      resolve(ok)
    }
    timer = setTimeout(() => finish(false), DECODE_TIMEOUT_MS)
    image.onload = () => finish(!providerIconSizeProblem(image.naturalWidth, image.naturalHeight))
    image.onerror = () => finish(false)
    image.src = icon
    if (typeof image.decode === 'function') {
      image.decode().then(
        () => finish(!providerIconSizeProblem(image.naturalWidth, image.naturalHeight)),
        () => finish(false)
      )
    }
  })
}

// What the picked file claims to be; the bytes still decide. A browser often leaves an SVG's type
// empty, so the extension speaks for those too.
export function providerIconFileHint(file: Pick<File, 'name' | 'type'>): ProviderIconFormat | 'other' | null {
  const type = file.type.toLowerCase()
  if (type === 'image/png') return 'png'
  if (type === 'image/svg+xml') return 'svg'
  if (type.startsWith('image/')) return 'other'
  const dot = file.name.lastIndexOf('.')
  const extension = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : ''
  if (extension === 'png') return 'png'
  if (extension === 'svg') return 'svg'
  return OTHER_IMAGE_EXTENSIONS.has(extension) ? 'other' : null
}

// Reads the picked file, checks its size and contents and confirms the browser can draw it before
// anything is sent to core. The saved icon stays as it is when this fails.
export async function loadProviderIconFile(file: Pick<File, 'name' | 'type' | 'size' | 'arrayBuffer'>): Promise<ProviderIconUploadResult> {
  if (file.size === 0) return { ok: false, problem: 'empty' }
  if (file.size > MAX_PROVIDER_ICON_BYTES) return { ok: false, problem: 'too-large' }
  const hint = providerIconFileHint(file)
  if (hint === 'other') return { ok: false, problem: 'unsupported-format' }
  let bytes: Uint8Array
  try { bytes = new Uint8Array(await file.arrayBuffer()) } catch { return { ok: false, problem: 'read-failed' } }
  const problem = providerIconBytesProblem(bytes, hint)
  if (problem) return { ok: false, problem }
  const format = providerIconFormatOf(bytes)
  if (!format) return { ok: false, problem: 'invalid-content' }
  if (format === 'svg' && svgMarkupProblem(bytes)) return { ok: false, problem: 'invalid-content' }
  const icon = providerIconDataUrl(bytes, format)
  if (!(await providerIconDisplayable(icon))) return { ok: false, problem: 'invalid-content' }
  return { ok: true, icon }
}

export function providerIconProblemText(problem: ProviderIconUploadProblem): string {
  switch (problem) {
    case 'empty': return t('ModelProviderSettings.iconEmpty')
    case 'too-large': return t('ModelProviderSettings.iconTooLarge', { value1: MAX_PROVIDER_ICON_BYTES / 1024 })
    case 'unsupported-format': return t('ModelProviderSettings.iconUnsupportedFormat')
    case 'invalid-content': return t('ModelProviderSettings.iconInvalidContent')
    case 'read-failed': return t('ModelProviderSettings.iconReadFailed')
  }
}
