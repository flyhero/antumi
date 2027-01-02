import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { clampCropView, cropAvatarImage, cropSquare, drawCrop, maxAvatarZoom, wholeCropView, type CroppedImage, type CropView } from '../avatar-image'
import { useOccludesBrowser } from '../browser-occlusion'
import { t } from '../i18n'
import './avatar-crop.css'

// Twice the size it is shown at, for dense screens.
const CANVAS_SIDE = 560
const ZOOM_STEP = 0.1

// Which square of a picture becomes the avatar: dragged into place and zoomed.
export function AvatarCrop({ bitmap, round, onDone, onCancel }: {
  bitmap: ImageBitmap; round: boolean; onDone: (image: CroppedImage | null) => void; onCancel: () => void
}) {
  useOccludesBrowser()
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const title = useId()
  const [view, setView] = useState<CropView>(() => wholeCropView(bitmap))
  const [busy, setBusy] = useState(false)
  const held = useRef<{ x: number; y: number } | null>(null)
  const most = maxAvatarZoom(bitmap)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (context) drawCrop(context, bitmap, view, CANVAS_SIDE)
  }, [bitmap, view])

  // dx, dy: how far the picture moves, as a fraction of the square shown.
  const move = (dx: number, dy: number) => setView((current) => {
    const { side } = cropSquare(bitmap, current)
    return clampCropView(bitmap, { ...current, x: current.x - dx * side, y: current.y - dy * side })
  })
  const zoom = (next: number) => setView((current) => clampCropView(bitmap, { ...current, zoom: next }))
  const drag = (event: PointerEvent<HTMLCanvasElement>) => {
    const from = held.current
    if (!from) return
    const shown = event.currentTarget.clientWidth
    held.current = { x: event.clientX, y: event.clientY }
    move((event.clientX - from.x) / shown, (event.clientY - from.y) / shown)
  }
  const press = (event: KeyboardEvent) => {
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-0.02, 0], ArrowRight: [0.02, 0], ArrowUp: [0, -0.02], ArrowDown: [0, 0.02] }
    const by = arrows[event.key]
    if (by) move(...by)
    else if (event.key === '+' || event.key === '=') zoom(view.zoom + ZOOM_STEP)
    else if (event.key === '-') zoom(view.zoom - ZOOM_STEP)
    else return
    event.preventDefault()
  }
  const done = async () => {
    setBusy(true)
    onDone(await cropAvatarImage(bitmap, view).catch(() => null))
  }
  return <dialog ref={dialog} className="modal avatar-crop" aria-labelledby={title}
    onCancel={(event) => { event.stopPropagation(); event.preventDefault(); onCancel() }}
    onClick={(event) => event.stopPropagation()}>
    <div className="modal-body">
      <header className="modal-header"><h2 id={title}>{t('AvatarCrop.title')}</h2></header>
      <canvas ref={canvas} className="avatar-crop-view" data-round={round || undefined} width={CANVAS_SIDE} height={CANVAS_SIDE}
        tabIndex={0} aria-label={t('AvatarCrop.hint')} onKeyDown={press}
        onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); held.current = { x: event.clientX, y: event.clientY } }}
        onPointerMove={drag} onPointerUp={() => { held.current = null }} onPointerCancel={() => { held.current = null }}
        onWheel={(event) => zoom(view.zoom - event.deltaY / 500)} />
      <p className="muted">{t('AvatarCrop.hint')}</p>
      {most > 1 && <label className="avatar-crop-zoom">
        <span>{t('AvatarCrop.zoom')}</span>
        <input type="range" min={1} max={most} step="any" value={view.zoom} onChange={(event) => zoom(Number(event.target.value))} />
      </label>}
      <footer>
        <button type="button" className="button ghost" onClick={onCancel}>{t('ChatCommandSettings.cancel')}</button>
        <button type="button" className="button primary" disabled={busy} onClick={() => void done()}>{t('AvatarPicker.apply')}</button>
      </footer>
    </div>
  </dialog>
}
