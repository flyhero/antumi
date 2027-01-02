import type { ReactNode } from 'react'
import { defaultProjectColor } from '@antumi/protocol'
import { ChevronRightIcon } from './icons'
import './plugin-market.css'

type Logo = {
  // A picture, shown in its own colours in place of the icon.
  image?: string | null
  icon: ReactNode
  identity: string
}

export function MarketLogo({ image, icon, identity }: Logo) {
  return <span className="market-logo" aria-hidden="true" data-image={image ? '' : undefined} data-project-color={image ? undefined : defaultProjectColor(identity)}>{image ? <img src={image} alt="" draggable={false} /> : icon}</span>
}

type Props = Logo & {
  name: string
  // Right after the name, like a verified badge.
  badge?: ReactNode
  labelId?: string
  meta?: ReactNode
  action?: ReactNode
  // Opens the details: the name becomes a button that stretches over the whole card.
  onOpen?: () => void
}

export function MarketCardHead({ image, icon, identity, name, badge, labelId, meta, action, onOpen }: Props) {
  return <div className="market-card-head">
    <MarketLogo image={image} icon={icon} identity={identity} />
    <div className="market-card-who">
      {onOpen
        ? <button type="button" className="market-card-name" id={labelId} title={name} aria-haspopup="dialog" onClick={onOpen}>{name}{badge}<ChevronRightIcon /></button>
        : <strong className="market-card-title" id={labelId} title={name}>{name}{badge}</strong>}
      {meta && <div className="market-card-meta">{meta}</div>}
    </div>
    {action}
  </div>
}
