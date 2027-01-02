import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { readAvatarSource, type AvatarSourceProblem, type CroppedImage } from '../avatar-image'
import { t } from '../i18n'
import { AvatarCrop } from './AvatarCrop'

const problems = {
  'too-large': () => t('AvatarCrop.tooLarge'),
  'too-small': () => t('AvatarCrop.tooSmall'),
  unreadable: () => t('AvatarPicker.unreadable')
} satisfies Record<AvatarSourceProblem, () => string>

// Picks one picture, by the button or dropped on it, then has it cropped as it will be kept.
export function AvatarUpload({ className, disabled, round = false, children, onPick, onProblem }: {
  className: string; disabled?: boolean; round?: boolean; children: ReactNode
  onPick: (image: CroppedImage) => void
  // null: the last problem no longer stands.
  onProblem: (message: string | null) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const [source, setSource] = useState<ImageBitmap | null>(null)
  useEffect(() => () => source?.close(), [source])
  const take = async (file: File | undefined) => {
    if (!file) return
    const read = await readAvatarSource(file)
    if (typeof read === 'string') return onProblem(problems[read]())
    onProblem(null)
    setSource(read)
  }
  const drag = (event: DragEvent) => {
    if (disabled || !event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    setOver(true)
  }
  return <>
    <button type="button" className={className} disabled={disabled} data-over={over || undefined}
      onClick={() => input.current?.click()} onDragOver={drag} onDragLeave={() => setOver(false)}
      onDrop={(event) => { if (disabled) return; event.preventDefault(); setOver(false); void take(event.dataTransfer.files[0]) }}>
      {children}
    </button>
    <input ref={input} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif"
      onClick={(event) => event.stopPropagation()}
      onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; void take(file) }} />
    {source && createPortal(<AvatarCrop bitmap={source} round={round} onCancel={() => setSource(null)}
      onDone={(image) => { setSource(null); if (image) onPick(image); else onProblem(problems.unreadable()) }} />, document.body)}
  </>
}
