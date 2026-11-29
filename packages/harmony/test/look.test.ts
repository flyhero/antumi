import { describe, expect, it } from 'vitest'
import { TRANSLATE_LANGUAGES as DESKTOP_LANGUAGES, LANGUAGE_NAMES } from '@antumi/protocol'
import { TRANSLATE_LANGUAGES, languageName, needsTranslation, translateLanguageOf } from '../entry/src/main/ets/model/translation'
import { PALETTES, THEME_MODES, paletteColors, paletteOf, themeModeOf } from '../entry/src/main/ets/model/palettes'
import { BACKDROPS, DEFAULT_BACKDROP, backdropPainting, backdropSettingsJson, backdropSettingsOf, surfaceShares, withAlpha } from '../entry/src/main/ets/model/backdrops'
import { MARKDOWN_SAMPLE, MARKDOWN_THEMES, brightMarkdownTheme, markdownColors, markdownThemeOf } from '../entry/src/main/ets/model/markdown-themes'
import { parseMarkdown } from '../entry/src/main/ets/model/markdown'

// The phone's translating and colours, against the desktop's: the same languages, the same rule for
// what counts as foreign, the same palettes.
describe('the HarmonyOS app\'s translating', () => {
  it('offers the languages the desktop does, by the same names', () => {
    expect(TRANSLATE_LANGUAGES).toEqual([...DESKTOP_LANGUAGES])
    for (const tag of DESKTOP_LANGUAGES) expect(languageName(tag)).toBe(LANGUAGE_NAMES[tag])
    expect(translateLanguageOf('fr')).toBe('zh-CN')
    expect(translateLanguageOf(null)).toBe('zh-CN')
  })

  it('tells a reply in another language as the desktop does', () => {
    const english = 'The login button does not respond on mobile. I will check the handler and the CSS that covers it.'
    const chinese = '登录按钮在手机上点不动。我去看一下点击处理和挡住它的样式。'
    expect(needsTranslation(english, 'zh-CN')).toBe(true)
    expect(needsTranslation(chinese, 'zh-CN')).toBe(false)
    expect(needsTranslation('把 `num_turns` 为 0 的回合隐藏掉，见 packages/core/src/agents/claude/claude-stream.ts 和 https://example.com/a/b', 'zh-CN')).toBe(false)
    expect(needsTranslation('このボタンはスマートフォンで押せません。原因を調べます。', 'zh-CN')).toBe(true)
    expect(needsTranslation(chinese, 'en')).toBe(true)
    expect(needsTranslation(english, 'en')).toBe(false)
    expect(needsTranslation(chinese, 'ja')).toBe(true)
    expect(needsTranslation('로그인 버튼이 모바일에서 눌리지 않습니다. 원인을 확인하겠습니다.', 'ko')).toBe(false)
    // Too little prose, or only code: nothing to translate.
    expect(needsTranslation('Done.', 'zh-CN')).toBe(false)
    expect(needsTranslation('```ts\nconst answer = computeTheAnswer(input, options, more, things)\n```', 'zh-CN')).toBe(false)
  })
})

describe('the HarmonyOS app\'s palettes', () => {
  it('has the desktop\'s palettes, each a full light and dark set', () => {
    expect(PALETTES).toEqual(['terracotta', 'indigo', 'nord', 'paper', 'catppuccin'])
    expect(THEME_MODES).toEqual(['light', 'dark', 'system'])
    const names = Object.keys(paletteColors('terracotta', false)).sort()
    for (const palette of PALETTES) {
      for (const dark of [false, true]) {
        const colors = paletteColors(palette, dark)
        expect(Object.keys(colors).sort()).toEqual(names)
        for (const value of Object.values(colors)) expect(value).toMatch(/^#[0-9A-F]{8}$/)
      }
    }
  })

  it('takes the desktop\'s accent and canvas for each palette, and keeps the app\'s own look by default', () => {
    expect(paletteColors('nord', false).accent).toBe('#FF5E81AC')
    expect(paletteColors('nord', true).bg).toBe('#FF2E3440')
    expect(paletteColors('catppuccin', true).accent).toBe('#FFCBA6F7')
    expect(paletteColors('terracotta', false)).toMatchObject({ bg: '#FFF5F5F3', accent: '#FFC2542D' })
    expect(paletteColors('terracotta', true)).toMatchObject({ bg: '#FF0B0B0C', accent: '#FFE5794D' })
    expect(paletteOf('neon')).toBe('terracotta')
    expect(themeModeOf('dim')).toBe('system')
  })
})

describe('the HarmonyOS app\'s backgrounds', () => {
  it('has the desktop\'s gradients, each painted for light and dark', () => {
    expect(BACKDROPS).toEqual(['sea-glass', 'funky-fresh', 'aurora', 'sunset', 'nebula', 'forest'])
    for (const preset of BACKDROPS) {
      for (const dark of [false, true]) {
        const painting = backdropPainting(preset, dark)
        expect(painting.base).toHaveLength(3)
        for (const color of [...painting.base, ...painting.spots.map((spot) => spot.color)]) expect(color).toMatch(/^#[0-9A-F]{8}$/)
      }
    }
    // The desktop's aurora: sky-blue, violet and green spots over a pale (or deep) wash.
    expect(backdropPainting('aurora', false).base).toEqual(['#FFE0F2FE', '#FFEDE9FE', '#FFECFDF5'])
    expect(backdropPainting('aurora', true).spots.map((spot) => spot.color)).toEqual(['#AD38BDF8', '#ADA855F7', '#8510B981'])
  })

  it('keeps settings within the desktop\'s ranges, and starts off', () => {
    expect(backdropSettingsOf(null)).toEqual(DEFAULT_BACKDROP)
    expect(DEFAULT_BACKDROP).toMatchObject({ mode: 'none', preset: 'aurora', opacity: 65, blur: 0, surfaceOpacity: 68, fit: 'cover' })
    const saved = backdropSettingsJson({ mode: 'image', preset: 'forest', opacity: 300, blur: -4, surfaceOpacity: 12, fit: 'contain' })
    expect(backdropSettingsOf(saved)).toEqual({ mode: 'image', preset: 'forest', opacity: 100, blur: 0, surfaceOpacity: 30, fit: 'contain' })
    expect(backdropSettingsOf('{"mode":"video","preset":"lava"}')).toMatchObject({ mode: 'none', preset: 'aurora' })
    expect(backdropSettingsOf('not json')).toEqual(DEFAULT_BACKDROP)
  })

  it('keeps cards readable over a background at any setting, the page letting most through', () => {
    for (const level of [30, 68, 95]) {
      const shares = surfaceShares(level)
      expect(shares.surface).toBeGreaterThan(0.6)
      expect(shares.raised).toBeGreaterThanOrEqual(shares.surface)
      expect(shares.page).toBeLessThan(shares.surface)
    }
    expect(withAlpha('#FFC2542D', 0.5)).toBe('#80C2542D')
    expect(withAlpha('#1AC2542D', 1)).toBe('#1AC2542D')
  })
})

describe('the HarmonyOS app\'s Markdown themes', () => {
  it('has the desktop\'s themes and their colours for light and dark', () => {
    expect(MARKDOWN_THEMES).toEqual(['default', 'newsprint', 'quiet', 'sunset', 'ocean', 'neon'])
    expect(markdownColors('default', false)).toEqual({ accent: '', secondary: '', onAccent: '' })
    expect(markdownColors('sunset', false)).toEqual({ accent: '#FFB5362D', secondary: '#FF923951', onAccent: '#FFFFF4E8' })
    expect(markdownColors('ocean', true)).toMatchObject({ accent: '#FF4DE0D3', secondary: '#FFFFC578' })
    expect(markdownColors('neon', true).accent).toBe('#FFFF81D5')
    expect(MARKDOWN_THEMES.filter(brightMarkdownTheme)).toEqual(['sunset', 'ocean', 'neon'])
    expect(markdownThemeOf('vapor')).toBe('default')
  })

  it('previews with the desktop\'s sample, which has every part a theme changes', () => {
    const kinds = parseMarkdown(MARKDOWN_SAMPLE).map((block) => block.kind)
    for (const kind of ['heading', 'paragraph', 'quote', 'list', 'table']) expect(kinds).toContain(kind)
    expect(parseMarkdown(MARKDOWN_SAMPLE).filter((block) => block.kind === 'heading').map((block) => block.level)).toEqual([1, 2, 3])
  })
})
