import { useLayoutEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { agentAvatar, PALETTE, type AgentProfileAvatar } from '@antumi/protocol'
import { rememberAvatarImage, useAvatarImage, useAvatarImagesSupported, type CroppedImage } from '../avatar-image'
import { avatarStyle, avatarStyles, randomAvatar, type AvatarStyle } from '../avatar-style'
import { useOccludesBrowser } from '../browser-occlusion'
import { perform } from '../core-store'
import { useHostKey } from '../host-scope'
import { t } from '../i18n'
import { MascotAvatar } from './AgentAvatar'
import { AvatarUpload } from './AvatarUpload'
import { CheckIcon, PencilIcon, ShuffleIcon } from './icons'
import { Segmented } from './SettingsControls'
import './avatar-picker.css'

type Props = {
  id: string
  avatar: AgentProfileAvatar | undefined
  image: string | null | undefined
  disabled: boolean
  // image: left out, the picture stays as it was; null takes it away.
  onChange: (avatar: AgentProfileAvatar, image?: string | null) => void
}

export function AvatarPicker({ id, avatar, image, disabled, onChange }: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="profile-shuffle" aria-label={t('AvatarPicker.title')} title={t('AvatarPicker.title')}
      aria-haspopup="dialog" disabled={disabled} onClick={() => setOpen(true)}>
      <MascotAvatar id={id} avatar={avatar} image={image} /><span className="profile-shuffle-icon"><PencilIcon /></span>
    </button>
    {open && createPortal(<PickerDialog id={id} avatar={avatar} image={image} onChange={onChange} dismiss={() => setOpen(false)} />, document.body)}
  </>
}

function PickerDialog({ id, avatar, image, onChange, dismiss }: Omit<Props, 'disabled'> & { dismiss: () => void }) {
  useOccludesBrowser()
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [face, setFace] = useState(() => agentAvatar(id, avatar))
  const style = avatarStyle(face)
  const previous = useRef<Partial<Record<AvatarStyle, string>>>({})
  const host = useHostKey()
  const pictures = useAvatarImagesSupported()
  const [tab, setTab] = useState<AvatarStyle | 'image'>(() => image ? 'image' : style)
  const [picked, setPicked] = useState<CroppedImage | null>(null)
  const current = useAvatarImage(image)
  const picture = picked?.url ?? current
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  const switchTab = (next: AvatarStyle | 'image') => {
    setTab(next)
    setError(null)
    if (next === 'image' || next === style) return
    previous.current[style] = face.mascot
    setFace({ ...face, mascot: previous.current[next] ?? avatarStyles[next][0]!.id })
  }
  const apply = async () => {
    if (tab !== 'image') {
      onChange(face, image ? null : undefined)
      return dismiss()
    }
    if (picked) {
      setUploading(true)
      const kept = await perform(host, (rpc) => rpc.call('avatarImages.upload', { data: picked.data }), setError)
      setUploading(false)
      if (!kept) return
      rememberAvatarImage(kept.id, picked.url)
      onChange(face, kept.id)
    }
    dismiss()
  }
  return <dialog ref={dialog} className="modal avatar-picker" aria-labelledby={title}
    onCancel={(event) => { event.stopPropagation(); event.preventDefault(); dismiss() }}
    onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) dismiss() }}>
    <div className="modal-body">
      <header className="modal-header">
        <h2 id={title}>{t('AvatarPicker.title')}</h2>
        {tab !== 'image' && <button type="button" className="button ghost" onClick={() => setFace(randomAvatar(face))}>
          <ShuffleIcon />{t('ProfileEditor.rerollAvatar')}
        </button>}
      </header>
      <div className="avatar-picker-preview">
        {tab === 'image' && picture
          ? <img className="agent-avatar" data-picture="" src={picture} alt="" draggable={false} />
          : <MascotAvatar id={id} avatar={face} />}
        <strong>{tab === 'image' ? t('AvatarPicker.image') : t('AvatarPicker.shape', { id: face.mascot })}</strong>
      </div>
      <Segmented<AvatarStyle | 'image'> labelId={title} value={tab} onChange={switchTab} options={[
        { value: 'bot', label: t('AvatarPicker.bot') }, { value: 'people', label: t('AvatarPicker.people') },
        ...(pictures ? [{ value: 'image' as const, label: t('AvatarPicker.image') }] : [])
      ]} />
      {tab === 'image' ? <div className="avatar-picker-image">
        <AvatarUpload className="avatar-picker-drop" round disabled={uploading} onProblem={setError} onPick={setPicked}>
          <strong>{picture ? t('AvatarPicker.replace') : t('AvatarPicker.choose')}</strong>
          <span className="muted">{t('AvatarPicker.hint')}</span>
        </AvatarUpload>
        {error && <p className="modal-error" role="alert">{error}</p>}
      </div> : <>
      <div className="avatar-picker-grid" role="radiogroup" aria-label={t(style === 'bot' ? 'AvatarPicker.bot' : 'AvatarPicker.people')}>
        {avatarStyles[style].map((item) => {
          const name = t('AvatarPicker.shape', { id: item.id })
          return <label key={item.id} title={name}>
            <input type="radio" name="mascot" aria-label={name} checked={face.mascot === item.id}
              onChange={() => setFace({ ...face, mascot: item.id })} />
            <MascotAvatar id={id} avatar={{ ...face, mascot: item.id }} />
          </label>
        })}
      </div>
      <div className="avatar-picker-colors" role="radiogroup" aria-label={t('AvatarPicker.palette')}>
        {PALETTE.map((color) => {
          const name = t('AvatarPicker.color', { id: color.id })
          return <label key={color.id} title={name} style={{ backgroundColor: color.base }}>
            <input type="radio" name="color" aria-label={name} checked={face.color === color.id}
              onChange={() => setFace({ ...face, color: color.id })} />
            {face.color === color.id && <CheckIcon />}
          </label>
        })}
      </div>
      </>}
      <footer>
        <button type="button" className="button ghost" onClick={dismiss}>{t('ChatCommandSettings.cancel')}</button>
        <button type="button" className="button primary" disabled={uploading || (tab === 'image' && !picture)} onClick={() => void apply()}>{t('AvatarPicker.apply')}</button>
      </footer>
    </div>
  </dialog>
}
