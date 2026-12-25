import { describe, expect, it } from 'vitest'
import { VoiceBars } from './voice-bars'

const tone = (hz: number, amplitude = 0.3) => Float32Array.from({ length: 512 }, (_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / 16_000))
const pitches = Array.from({ length: 16 }, (_, i) => i / 15)
const after = (bars: VoiceBars, frame: Float32Array | null, speaking: boolean, frames = 6) => {
  for (let i = 0; i < frames; i++) {
    bars.hear(frame, speaking)
    bars.step(16)
    bars.step(16)
  }
  return pitches.map((pitch) => bars.reach(pitch))
}
const longest = (reach: number[]) => reach.indexOf(Math.max(...reach))

describe('voice bars', () => {
  it('stand where the note is, higher for a higher one', () => {
    const low = longest(after(new VoiceBars(), tone(200), true))
    const middle = longest(after(new VoiceBars(), tone(900), true))
    const high = longest(after(new VoiceBars(), tone(4000), true))
    expect(low).toBeLessThan(middle)
    expect(middle).toBeLessThan(high)
  })

  it('never reach past their full length', () => {
    for (const hz of [120, 440, 3000]) {
      for (const reach of after(new VoiceBars(), tone(hz, 1), true)) {
        expect(reach).toBeGreaterThanOrEqual(0)
        expect(reach).toBeLessThanOrEqual(1)
      }
    }
  })

  it('go out with a syllable and back before the next', () => {
    const bars = new VoiceBars()
    const loud = Math.max(...after(bars, tone(300), true))
    const between = Math.max(...after(bars, tone(300, 0.01), true, 4))
    const again = Math.max(...after(bars, tone(300), true, 2))
    expect(loud).toBeGreaterThan(0.9)
    expect(between).toBeLessThan(0.4)
    expect(again).toBeGreaterThan(0.8)
  })

  it('fill out for a quiet voice too', () => {
    expect(Math.max(...after(new VoiceBars(), tone(300, 0.03), true))).toBeGreaterThan(0.9)
  })

  it('come to rest when nobody speaks', () => {
    const bars = new VoiceBars()
    after(bars, tone(300), true)
    expect(after(bars, tone(300, 0.005), false, 40).every((reach) => reach === 0)).toBe(true)
    expect(bars.step(16)).toBe(false)
  })
})
