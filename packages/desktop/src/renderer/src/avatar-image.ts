import { useEffect, useState } from 'react'
import { AVATAR_IMAGE_SIDE, MAX_AVATAR_IMAGE_BYTES, type RpcConnection } from '@antumi/protocol'
import { useCore } from './core-store'

// An id is the hash of its picture, so one fetched from any computer is the same everywhere.
const known = new Map<string, string>()
const asking = new WeakMap<RpcConnection, Map<string, Promise<boolean>>>()

function fetchImage(rpc: RpcConnection, id: string): Promise<boolean> {
  let asked = asking.get(rpc)
  if (!asked) asking.set(rpc, asked = new Map())
  let answer = asked.get(id)
  if (!answer) {
    const settled = asked
    answer = rpc.call('avatarImages.get', { id }).then(({ image }) => {
      if (image) known.set(id, image)
      return image !== null
    }, () => false).then((found) => {
      // Not there now may be there the next time it is shown.
      if (!found) settled.delete(id)
      return found
    })
    asked.set(id, answer)
  }
  return answer
}

// The picture as a data URL; null with none, until it arrives, or where this computer has no such
// picture, and the drawn face or badge shows meanwhile.
export function useAvatarImage(id: string | null | undefined): string | null {
  const rpc = useCore((state) => state.rpc)
  const [, arrived] = useState(0)
  useEffect(() => {
    if (!id || known.has(id) || !rpc?.features.includes('avatar-images')) return
    let current = true
    void fetchImage(rpc, id).then((found) => { if (current && found) arrived((count) => count + 1) })
    return () => { current = false }
  }, [rpc, id])
  return id ? known.get(id) ?? null : null
}

export function useAvatarImagesSupported(): boolean {
  return useCore((state) => state.rpc?.features.includes('avatar-images') ?? false)
}

// One just uploaded shows without being asked back for.
export function rememberAvatarImage(id: string, url: string): void {
  known.set(id, url)
}

export type CroppedImage = { data: string; url: string }

export const MAX_AVATAR_SOURCE_BYTES = 10 * 1024 * 1024
// Less of a picture than this is blurry as an avatar.
export const MIN_AVATAR_SOURCE_SIDE = 128
const MAX_AVATAR_ZOOM = 4

export type AvatarSourceProblem = 'too-large' | 'too-small' | 'unreadable'

// The picture picked, decoded to be cropped; the caller closes it.
export async function readAvatarSource(file: Blob): Promise<ImageBitmap | AvatarSourceProblem> {
  if (file.size > MAX_AVATAR_SOURCE_BYTES) return 'too-large'
  let bitmap: ImageBitmap
  try { bitmap = await createImageBitmap(file) } catch { return 'unreadable' }
  if (Math.min(bitmap.width, bitmap.height) >= MIN_AVATAR_SOURCE_SIDE) return bitmap
  bitmap.close()
  return 'too-small'
}

export type PictureSize = { width: number; height: number }
// What is being cropped out: how far zoomed in, and the middle of it in the picture's own pixels.
export type CropView = { zoom: number; x: number; y: number }

export function maxAvatarZoom({ width, height }: PictureSize): number {
  return Math.max(1, Math.min(MAX_AVATAR_ZOOM, Math.min(width, height) / MIN_AVATAR_SOURCE_SIDE))
}

const between = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

// The view kept inside the picture.
export function clampCropView(picture: PictureSize, view: CropView): CropView {
  const zoom = between(view.zoom, 1, maxAvatarZoom(picture))
  const half = Math.min(picture.width, picture.height) / zoom / 2
  return { zoom, x: between(view.x, half, picture.width - half), y: between(view.y, half, picture.height - half) }
}

export function wholeCropView({ width, height }: PictureSize): CropView {
  return { zoom: 1, x: width / 2, y: height / 2 }
}

export function cropSquare(picture: PictureSize, view: CropView): { x: number; y: number; side: number } {
  const { zoom, x, y } = clampCropView(picture, view)
  const side = Math.min(picture.width, picture.height) / zoom
  return { x: x - side / 2, y: y - side / 2, side }
}

export function drawCrop(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, bitmap: ImageBitmap, view: CropView, size: number): void {
  const { x, y, side } = cropSquare(bitmap, view)
  context.clearRect(0, 0, size, size)
  context.imageSmoothingQuality = 'high'
  context.drawImage(bitmap, x, y, side, side, 0, 0, size, size)
}

// The square the view shows, scaled down, so what core keeps is small whatever was picked.
export async function cropAvatarImage(bitmap: ImageBitmap, view: CropView): Promise<CroppedImage | null> {
  const size = Math.min(AVATAR_IMAGE_SIDE, Math.round(cropSquare(bitmap, view).side))
  const canvas = new OffscreenCanvas(size, size)
  const context = canvas.getContext('2d')
  if (!context) return null
  drawCrop(context, bitmap, view, size)
  let blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 })
  // A browser that cannot write WebP answers with a PNG, which may be too large to keep.
  if (blob.size > MAX_AVATAR_IMAGE_BYTES) blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
  return { data: url.slice(url.indexOf(',') + 1), url }
}
