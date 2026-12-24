import type { ReactNode } from 'react'
import { openOverview } from '../window-store'
import { t } from '../i18n'
import { HostedTitle, NamedTitle } from './HostPicker'
import { ArrowLeftIcon, CloseIcon } from './icons'

export function AgentsPageHeader({ mark, title, description, back, actions, closeDisabled, hosted = null }: {
  // Whose page it is, drawn before the title: a saved agent's face.
  mark?: ReactNode
  title: string
  description?: ReactNode
  // labelled: the back button says where it goes, for a step back that is not plainly "back".
  back?: { label: string; disabled?: boolean; labelled?: boolean; onClick(): void }
  actions?: ReactNode
  closeDisabled?: boolean
  // Of one host's page: whether another can be chosen, or the title only says whose it is, as an
  // editor's does.
  hosted?: 'choose' | 'named' | null
}) {
  return <header className="worktrees-header agents-page-header">
    {back && (back.labelled
      ? <button type="button" className="button ghost agents-page-back" disabled={back.disabled} onClick={back.onClick}><ArrowLeftIcon />{back.label}</button>
      : <button type="button" className="tool-button" aria-label={back.label} data-tooltip={back.label} disabled={back.disabled} onClick={back.onClick}><ArrowLeftIcon /></button>)}
    {mark && <span className="agents-page-mark" aria-hidden="true">{mark}</span>}
    <div className="worktrees-heading">{hosted === 'choose' ? <HostedTitle>{title}</HostedTitle> : hosted === 'named' ? <NamedTitle>{title}</NamedTitle> : <h2>{title}</h2>}{description && <p className="muted">{description}</p>}</div>
    {actions}
    <button type="button" className="tool-button" aria-label={t('BackdropPicker.close')} data-tooltip={t('BackdropPicker.close')} disabled={closeDisabled} onClick={openOverview}><CloseIcon /></button>
  </header>
}
