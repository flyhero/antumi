import { MAX_ENHANCE_TEXT } from '@antumi/protocol'
import { t } from '../i18n'
import type { PromptEnhanceHandle } from '../prompt-enhance'
import { CloseIcon, MagicWandIcon, MagicWandOffIcon } from './icons'
import { Spinner } from './Spinner'
import './prompt-enhance.css'

// Beside send: rewrites the message on a small model, stops that, then puts the original back.
export function PromptEnhanceButton({ enhance }: { enhance: PromptEnhanceHandle }) {
  if (!enhance.visible) return null
  const { phase } = enhance
  const label = phase === 'busy' ? t('PromptEnhance.enhancing') : phase === 'enhanced' ? t('PromptEnhance.undo') : enhance.tooLong ? t('PromptEnhance.tooLong', { max: MAX_ENHANCE_TEXT }) : t('PromptEnhance.hint')
  return (
    <button
      type="button"
      className="chat-enhance-button"
      data-phase={phase}
      aria-label={phase === 'idle' ? t('PromptEnhance.enhance') : label}
      aria-busy={phase === 'busy' || undefined}
      disabled={enhance.disabled}
      data-tooltip={label}
      data-tooltip-side="top-end"
      onClick={enhance.press}
    >
      {phase === 'busy' ? <Spinner /> : phase === 'enhanced' ? <MagicWandOffIcon /> : <MagicWandIcon />}
    </button>
  )
}

export function PromptEnhanceNotice({ enhance }: { enhance: PromptEnhanceHandle }) {
  if (!enhance.visible || !enhance.notice) return null
  return (
    <div className="chat-enhance-notice" data-tone={enhance.notice.tone} role="status">
      <span>{enhance.notice.text}</span>
      <button type="button" className="chat-enhance-dismiss" aria-label={t('PromptEnhance.dismiss')} onClick={enhance.dismiss}><CloseIcon /></button>
    </div>
  )
}
