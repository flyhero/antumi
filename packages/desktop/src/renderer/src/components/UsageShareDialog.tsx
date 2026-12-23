import { useEffect, useId, useRef, useState } from 'react'
import { isDarkTheme } from '../appearance'
import { useOccludesBrowser } from '../browser-occlusion'
import { elementPng } from '../element-image'
import { localized, t } from '../i18n'
import { usageCardKinds, type UsageCardKind } from '../usage-card'
import type { DashboardSnapshot } from '../usage-report'
import { CheckIcon, CloseIcon, CopyIcon, DownloadIcon } from './icons'
import { Segmented, Toggle } from './SettingsControls'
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
  const [done, setDone] = useState<'copied' | 'failed' | null>(null)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  useEffect(() => {
    if (done !== 'copied') return
    const timer = setTimeout(() => setDone(null), 2000)
    return () => clearTimeout(timer)
  }, [done])

  // The report refreshes under the dialog, and may no longer have the chosen card.
  const kinds = usageCardKinds(snapshot)
  const kind = kinds.includes(chosen) ? chosen : 'overview'
  const picture = () => card.current
    ? elementPng(card.current, { ...USAGE_CARD, scale: SCALE, variables: USAGE_CARD_VARIABLES })
    : Promise.reject(new Error('the card is gone'))
  // The write starts within the click, which the clipboard asks for, and waits for the picture.
  const copy = () => navigator.clipboard.write([new ClipboardItem({ 'image/png': picture() })]).then(() => setDone('copied'), () => setDone('failed'))
  const save = async () => {
    try {
      const url = URL.createObjectURL(await picture())
      const link = document.createElement('a')
      link.href = url
      link.download = `antumi-${kind}-${snapshot.usage?.days.at(-1)?.day ?? ''}.png`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setDone(null)
    } catch {
      setDone('failed')
    }
  }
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
            <div className="usage-share-actions">
              {done === 'failed' && <p role="alert">{t('UsageShare.failed')}</p>}
              <button type="button" className="button primary" onClick={() => void copy()}>{done === 'copied' ? <CheckIcon /> : <CopyIcon />}{done === 'copied' ? t('BranchStatus.copied') : t('ChatImages.copyImage')}</button>
              <button type="button" className="button" onClick={() => void save()}><DownloadIcon />{t('UsageShare.save')}</button>
            </div>
          </div>
        </div>
      </div>
    </dialog>
  )
}
