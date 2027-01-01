import { useEffect, useId, useRef, type ReactNode } from 'react'
import { useOccludesBrowser } from '../browser-occlusion'
import { t } from '../i18n'
import { NamedTitle } from './HostPicker'
import { CloseIcon } from './icons'
import './plugin-market.css'

// The details of one thing in the market, over what opened it: a plugin, an MCP server or skills.
export function MarketDetailDialog({ title, refusal = null, onClose, children }: {
  title: string
  // Why the last install or update of it failed.
  refusal?: string | null
  onClose: () => void
  children: ReactNode
}) {
  useOccludesBrowser()
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useEffect(() => { const element = dialog.current; element?.showModal(); return () => element?.close() }, [])
  return <dialog ref={dialog} className="modal plugin-market-dialog" data-detail="" aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); onClose() }}>
    <header className="plugin-market-header">
      <div className="plugin-market-title-row">
        <NamedTitle id={titleId}>{title}</NamedTitle>
        <button type="button" className="icon-button plugin-market-close" aria-label={t('BackdropPicker.close')} onClick={onClose}><CloseIcon /></button>
      </div>
      {refusal && <p className="modal-error" role="alert">{refusal}</p>}
    </header>
    <div className="plugin-market-body"><div className="plugin-market-detail">{children}</div></div>
  </dialog>
}

// What it is and its one action, at the top of the details.
export function MarketDetailHero({ logo, name, badge, meta, action, description, links }: {
  logo: ReactNode
  name: string
  badge?: ReactNode
  meta: ReactNode
  action: ReactNode
  description: string | null
  links: ReactNode
}) {
  return <div className="market-hero">
    <svg className="market-branches" viewBox="0 0 330 150" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M0 123H92C146 123 124 34 188 34H340M45 88H340M96 88C150 88 138 129 194 129H340" />
      <circle cx="72" cy="123" r="6" /><circle cx="181" cy="34" r="6" /><circle cx="96" cy="88" r="6" />
      <circle cx="203" cy="88" r="6" /><circle cx="250" cy="129" r="6" /><circle cx="300" cy="34" r="6" />
    </svg>
    <div className="plugin-market-detail-head">
      <div className="plugin-market-detail-who">
        {logo}
        <div>
          <h3 className="plugin-market-detail-name">{name}{badge}</h3>
          <p className="plugin-market-detail-meta">{meta}</p>
        </div>
      </div>
      <div className="plugin-market-detail-action">{action}</div>
    </div>
    {description && <p className="plugin-market-detail-description">{description}</p>}
    {links && <div className="market-links">{links}</div>}
  </div>
}
