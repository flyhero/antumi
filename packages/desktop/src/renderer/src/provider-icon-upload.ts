import { MAX_PROVIDER_ICON_BYTES, providerIconBytesProblem, providerIconDataUrl, providerIconFormatOf, type ProviderIconFormat, type ProviderIconProblem } from '@antumi/protocol'
import { t } from './i18n'

export type ProviderIconUploadProblem = ProviderIconProblem | 'read-failed'
export type ProviderIconUploadResult = { ok: true; icon: string } | { ok: false; problem: ProviderIconUploadProblem }

const OTHER_IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'avif', 'tif', 'tiff', 'heic', 'heif'])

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

// Reads the picked file and checks its size and contents before anything is sent to core. The
// saved icon stays as it is when this fails.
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
  return { ok: true, icon: providerIconDataUrl(bytes, format) }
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
