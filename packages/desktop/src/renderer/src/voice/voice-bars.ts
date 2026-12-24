import { VOICE_SAMPLE_RATE } from './wav-encoder'

// Where a voice has its melody and its consonants, split by ear: each band as wide as it sounds.
const LOWEST_HZ = 110
const HIGHEST_HZ = 6000
const BANDS = 14
// Quieter than a band's recent loudest by this much is at rest. Narrow, so syllables part.
const RANGE_DB = 22
// A band far below the loudest one holds only noise, and is not drawn up to full length.
const BAND_FLOOR_DB = 24
// How fast the loudest heard so far is forgotten, for a voice that turns quieter.
const PEAK_FALL_DB_PER_FRAME = 0.25
const ATTACK_MS = 22
const RELEASE_MS = 95

// Power per band of one frame, whose length is a power of two, in dB.
export function bandLoudness(frame: Float32Array): number[] {
  const size = frame.length
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  for (let i = 0, reversed = 0; i < size; i++) {
    re[reversed] = (frame[i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1)))
    let bit = size >> 1
    for (; bit > 0 && reversed & bit; bit >>= 1) reversed ^= bit
    reversed |= bit
  }
  for (let span = 2; span <= size; span *= 2) {
    const half = span / 2
    for (let k = 0; k < half; k++) {
      const cos = Math.cos((-2 * Math.PI * k) / span)
      const sin = Math.sin((-2 * Math.PI * k) / span)
      for (let at = k; at < size; at += span) {
        const other = at + half
        const real = (re[other] ?? 0) * cos - (im[other] ?? 0) * sin
        const imaginary = (re[other] ?? 0) * sin + (im[other] ?? 0) * cos
        re[other] = (re[at] ?? 0) - real
        im[other] = (im[at] ?? 0) - imaginary
        re[at] = (re[at] ?? 0) + real
        im[at] = (im[at] ?? 0) + imaginary
      }
    }
  }
  const edge = (band: number) => (LOWEST_HZ * (HIGHEST_HZ / LOWEST_HZ) ** (band / BANDS) * size) / VOICE_SAMPLE_RATE
  return Array.from({ length: BANDS }, (_, band) => {
    // The lowest bands are narrower than a bin: each still reads the one it falls in.
    const from = Math.round(edge(band))
    const to = Math.max(from + 1, Math.round(edge(band + 1)))
    let power = 0
    for (let bin = from; bin < to; bin++) power = Math.max(power, (re[bin] ?? 0) ** 2 + (im[bin] ?? 0) ** 2)
    return 10 * Math.log10(power + 1e-9)
  })
}

// Bars that move as the voice does, low notes at one end and high ones at the other: out with each
// syllable, back between them, and at rest when nobody speaks.
export class VoiceBars {
  private readonly targets = new Array<number>(BANDS).fill(0)
  private readonly levels = new Array<number>(BANDS).fill(0)
  private readonly peaks = new Array<number>(BANDS).fill(-Infinity)

  hear(frame: Float32Array | null, speaking: boolean): void {
    if (!frame || !speaking) {
      this.targets.fill(0)
      return
    }
    const loudness = bandLoudness(frame)
    loudness.forEach((db, band) => { this.peaks[band] = Math.max(db, (this.peaks[band] ?? db) - PEAK_FALL_DB_PER_FRAME) })
    const loudest = Math.max(...this.peaks)
    loudness.forEach((db, band) => {
      const peak = Math.max(this.peaks[band] ?? db, loudest - BAND_FLOOR_DB)
      this.targets[band] = Math.min(1, Math.max(0, 1 + (db - peak) / RANGE_DB)) ** 1.5
    })
  }

  // Moves on by a frame of the screen; false once all are at rest.
  step(elapsedMs: number): boolean {
    let moving = false
    this.targets.forEach((target, band) => {
      const level = this.levels[band] ?? 0
      const next = level + (target - level) * (1 - Math.exp(-elapsedMs / (target > level ? ATTACK_MS : RELEASE_MS)))
      this.levels[band] = target === 0 && next < 0.01 ? 0 : next
      if (this.levels[band]) moving = true
    })
    return moving
  }

  // How far out the bar at this pitch is, 0 to 1; pitch goes from 0, the lowest, to 1. Between two
  // bands it eases from one to the other, so the bars together draw one wave.
  reach(pitch: number): number {
    const at = Math.min(1, Math.max(0, pitch)) * (BANDS - 1)
    const band = Math.floor(at)
    const low = this.levels[band] ?? 0
    const high = this.levels[band + 1] ?? low
    return low + (high - low) * (0.5 - 0.5 * Math.cos(Math.PI * (at - band)))
  }
}
