import type { UiLocale } from '@antumi/protocol'

// The languages the interface offers, in the order the language setting lists them. A file in
// locales/ that is not here is a translation in progress: it may be partial, is never offered, and
// tests check only the keys it has.
export const OFFERED_LANGUAGES = ['zh-CN', 'en'] as const

const base = (tag: string) => tag.split('-')[0]?.toLowerCase()

// The offered language for a system language: the same tag, else the same base language
// (zh-TW reads zh-CN, as it always has), else English.
export function offeredLanguage(tag: string | undefined): string {
  if (!tag) return 'en'
  return OFFERED_LANGUAGES.find((each) => each.toLowerCase() === tag.toLowerCase())
    ?? OFFERED_LANGUAGES.find((each) => base(each) === base(tag))
    ?? 'en'
}

// Text outside the catalog (pets, agent descriptors) comes in Chinese and English
// only: a Chinese interface reads the Chinese, every other language the English.
export function contentLocale(language: string): UiLocale {
  return base(language) === 'zh' ? 'zh-CN' : 'en'
}
