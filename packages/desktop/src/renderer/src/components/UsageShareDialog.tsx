import { useEffect, useId, useRef, useState } from 'react'
import { isDarkTheme } from '../appearance'
import { useOccludesBrowser } from '../browser-occlusion'
import { localized, t } from '../i18n'
import { usageCardKinds, type UsageCardKind } from '../usage-card'
import type { DashboardSnapshot } from '../usage-report'
import { CloseIcon } from './icons'
import { Segmented, Toggle } from './SettingsControls'
import { SharePictureActions } from './SharePicture'
import { USAGE_CARD, USAGE_CARD_VARIABLES, UsageCard } from './UsageCard'

// 1080 × 1440, the 3:4 the feeds people post to show whole.
const SCALE = 2

const KIND_LABEL: Record<UsageCardKind, string> = localized(() => ({
  overview: t('OverviewEntry.overview_1276'), models: t('AgentModelPicker.model'), agents: 'Agent', projects: t('GitPage.project'), activity: t('ActivityHeatmap.activity')
}))
const SCHEMES = localized(() => [{ value: 'light', label: t('SettingsPage.light') }, { value: 'dark', label: t('SettingsPage.dark') }] as const)

export function UsageShareDialog({ snapshot, onClose }: { snapshot: DashboardSnapshot; onClose: () => void }) {
  useOccludesBrowser()
  const dialog = useRef<HTMLDialogElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const id = useId()
  const [chosen, setChosen] = useState<UsageCardKind>('overview')
  const [scheme, setScheme] = useState<'light' | 'dark'>(() => isDarkTheme() ? 'dark' : 'light')
  const [money, setMoney] = useState(true)
  const [names, setNames] = useState(false)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  // The report refreshes under the dialog, and may no longer have the chosen card.
  const kinds = usageCardKinds(snapshot)
  const kind = kinds.includes(chosen) ? chosen : 'overview'
  return (
    <dialog ref={dialog} className="modal usage-share-dialog" aria-labelledby={`${id}-title`}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="modal-body">
        <header className="modal-header">
          <h2 id={`${id}-title`}>{t('UsageShare.title')}</h2>
          <button type="button" className="icon-button modal-close" aria-label={t('BackdropPicker.close')} onClick={onClose}><CloseIcon /></button>
        </header>
        <div className="usage-share">
          <div className="usage-share-preview"><UsageCard ref={card} snapshot={snapshot} kind={kind} scheme={scheme} money={money} names={names} /></div>
          <div className="usage-share-options">
            <div className="usage-share-option">
              <span id={`${id}-kind`}>{t('UsageShare.content')}</span>
              <Segmented labelId={`${id}-kind`} value={kind} options={kinds.map((value) => ({ value, label: KIND_LABEL[value] }))} onChange={setChosen} />
            </div>
            <div className="usage-share-option">
              <span id={`${id}-scheme`}>{t('UsageShare.appearance')}</span>
              <Segmented labelId={`${id}-scheme`} value={scheme} options={SCHEMES} onChange={setScheme} />
            </div>
            {kind !== 'activity' && snapshot.usage?.totals.costUsd != null && (
              <div className="usage-share-option" data-inline>
                <span id={`${id}-money`}>{t('UsageShare.showCost')}</span>
                <Toggle labelId={`${id}-money`} checked={money} onChange={setMoney} />
              </div>
            )}
            {kind === 'projects' && (
              <div className="usage-share-option" data-inline>
                <span id={`${id}-names`}>{t('UsageShare.showProjectNames')}</span>
                <Toggle labelId={`${id}-names`} checked={names} onChange={setNames} />
              </div>
            )}
            <p className="muted">{t('UsageShare.privacy')}</p>
            <SharePictureActions card={card} image={{ ...USAGE_CARD, scale: SCALE, variables: USAGE_CARD_VARIABLES }} fileName={`antumi-${kind}-${snapshot.usage?.days.at(-1)?.day ?? ''}.png`} />
          </div>
        </div>
      </div>
    </dialog>
  )
}
