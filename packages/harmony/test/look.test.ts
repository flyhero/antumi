import { describe, expect, it } from 'vitest'
import { TRANSLATE_LANGUAGES as DESKTOP_LANGUAGES, LANGUAGE_NAMES } from '@antumi/protocol'
import { TRANSLATE_LANGUAGES, languageName, needsTranslation, translateLanguageOf } from '../entry/src/main/ets/model/translation'
import { PALETTES, THEME_MODES, paletteColors, paletteOf, themeModeOf } from '../entry/src/main/ets/model/palettes'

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
