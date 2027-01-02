import { describe, expect, it } from 'vitest'
import { clampCropView, cropSquare, maxAvatarZoom, readAvatarSource, wholeCropView, MAX_AVATAR_SOURCE_BYTES } from './avatar-image'

describe('avatar cropping', () => {
  const wide = { width: 1600, height: 800 }

  it('starts from the middle square', () => {
    expect(cropSquare(wide, wholeCropView(wide))).toEqual({ x: 400, y: 0, side: 800 })
  })

  it('stops at the edges of the picture', () => {
    expect(cropSquare(wide, { zoom: 1, x: 0, y: 900 })).toEqual({ x: 0, y: 0, side: 800 })
    expect(clampCropView(wide, { zoom: 2, x: 5000, y: 0 })).toEqual({ zoom: 2, x: 1400, y: 200 })
  })

  it('zooms no further than 128 pixels of picture, nor than four times', () => {
    expect(maxAvatarZoom(wide)).toBe(4)
    expect(maxAvatarZoom({ width: 256, height: 900 })).toBe(2)
    expect(maxAvatarZoom({ width: 128, height: 128 })).toBe(1)
    expect(clampCropView(wide, { zoom: 9, x: 800, y: 400 }).zoom).toBe(4)
    expect(clampCropView(wide, { zoom: 0.2, x: 800, y: 400 }).zoom).toBe(1)
  })

  it('refuses a file over the limit before reading it', async () => {
    expect(await readAvatarSource(new Blob([new Uint8Array(MAX_AVATAR_SOURCE_BYTES + 1)]))).toBe('too-large')
  })
})
