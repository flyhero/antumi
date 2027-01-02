import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { letterRead, markLetterRead, useDueLetter } from './due-letter'
import { getLanguage, setLanguage } from './i18n'
import { setPreference, usePreferences } from './preferences'
import { insideTestHost, renderToStaticMarkup } from './test-host'
import { LetterDialog } from './components/LetterDialog'

it('opens a greeting without statistics and marks only this Spring Festival read', async () => {
  const { letters, starPrompt } = usePreferences.getState()
  const language = getLanguage()
  const due = { letter: 'spring', year: 2027, day: 1 } as const
  try {
    await setLanguage('zh-CN')
    vi.useFakeTimers().setSystemTime(new Date(2027, 1, 6, 12))
    const saved = { ...letters, askOn: '9999-12-31', read: 30, yearRead: 2026, springRead: 0 }
    setPreference('letters', saved)
    expect(insideTestHost(useDueLetter)).toEqual(due)
    expect(letterRead(due, saved)).toBe(false)
    const html = renderToStaticMarkup(createElement(LetterDialog, { due, onClose: () => {}, onReview: () => {} }))
    expect(html).toContain('丁未羊年')
    expect(html).toContain('二〇二七年 · 正月初一')
    expect(html).toContain('data-year="2027"')
    expect(html).toContain('和惦记的人聊得忘了时间')
    expect(html).not.toContain('letter-review')
    expect(html).not.toContain('letter-postmark')
    markLetterRead(due.letter)
    const next = usePreferences.getState().letters
    expect(next).toEqual({ ...saved, springRead: 2027, openedOn: '2027-02-06' })
    expect(letterRead(due, next)).toBe(true)
    expect(insideTestHost(useDueLetter)).toBeNull()
  } finally {
    vi.useRealTimers()
    setPreference('letters', letters)
    setPreference('starPrompt', starPrompt)
    await setLanguage(language)
  }
})
