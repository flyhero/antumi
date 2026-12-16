import { describe, expect, it } from 'vitest'
import { contextLevel, DEFAULT_CONTEXT_THRESHOLDS, normalizeContextThresholds } from './context-warning'

describe('context warnings', () => {
  it('keeps the desktop defaults', () => {
    expect(DEFAULT_CONTEXT_THRESHOLDS).toEqual({ warning: 60, critical: 85 })
  })

  it('turns yellow at the warning share and red at the critical one', () => {
    expect(contextLevel({ used: 119_999, window: 200_000 })).toBe('normal')
    expect(contextLevel({ used: 120_000, window: 200_000 })).toBe('warning')
    expect(contextLevel({ used: 169_999, window: 200_000 })).toBe('warning')
    expect(contextLevel({ used: 170_000, window: 200_000 })).toBe('critical')
  })

  it('goes by the thresholds the user set', () => {
    const thresholds = { warning: 30, critical: 50 }
    expect(contextLevel({ used: 59_999, window: 200_000 }, thresholds)).toBe('normal')
    expect(contextLevel({ used: 60_000, window: 200_000 }, thresholds)).toBe('warning')
    expect(contextLevel({ used: 99_999, window: 200_000 }, thresholds)).toBe('warning')
    expect(contextLevel({ used: 100_000, window: 200_000 }, thresholds)).toBe('critical')
  })

  it('invents no share without a window', () => {
    expect(contextLevel(null)).toBeNull()
    expect(contextLevel({ used: 42_000, window: null })).toBeNull()
    expect(contextLevel({ used: 42_000, window: 0 })).toBeNull()
  })

  it('keeps saved thresholds ordered and within percentages', () => {
    expect(normalizeContextThresholds(90, 85)).toEqual({ warning: 90, critical: 91 })
    expect(normalizeContextThresholds(0, 0)).toEqual({ warning: 1, critical: 2 })
    expect(normalizeContextThresholds(200, 300)).toEqual({ warning: 99, critical: 100 })
    expect(normalizeContextThresholds(Number.NaN, Number.NaN)).toEqual(DEFAULT_CONTEXT_THRESHOLDS)
  })
})
