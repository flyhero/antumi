import { canOpenOverviewWindow, openOverviewWindow } from '../desktop-bridge'
import { t } from '../i18n'
import { dayWithWeekday } from '../labels'
import type { Overview } from '../overview'
import { showError } from '../window-store'
import { DashboardIcon, PopOutIcon } from './icons'

function Bot({ transform, color }: { transform: string; color: string }) {
  return <g transform={transform} color={color}>
    <circle r="17.5" fill="var(--surface)" stroke="currentColor" strokeOpacity=".26" />
    <circle r="15" fill="currentColor" opacity=".085" />
    <g opacity=".88">
      <rect x="-10.4" y="-6.2" rx="5.1" width="20.8" height="14" fill="currentColor" />
      <path d="M0-5v-5" stroke="currentColor" strokeWidth="1.6" />
      <circle r="1.9" cy="-10.6" fill="currentColor" />
      <path d="M-3.8-.9v3.4m7.6-3.4v3.4" stroke="var(--surface)" strokeLinecap="round" strokeWidth="2.5" />
    </g>
  </g>
}

function AgentLinks() {
  return <svg className="overview-links" viewBox="0 0 510 66" fill="none" aria-hidden="true">
    <g stroke="currentColor" strokeWidth="1.3" opacity=".3">
      <path d="M0 46H65C99 46 95 26 135 26H166C193 26 198 45 229 45H256C290 45 291 21 325 21H346C382 21 379 41 410 41H510" />
      <path strokeDasharray="3.6 4" d="M0 18H71C121 18 111 47 155 47H173C211 47 203 18 244 18H259C289 18 292 48 332 48H345C380 48 382 15 420 15H510" />
    </g>
    <circle cx="94" cy="40" r="2.7" fill="currentColor" opacity=".65" />
    <circle cx="172" cy="47" r="2.5" fill="var(--project-teal)" opacity=".66" />
    <circle cx="253" cy="18" r="2.8" fill="currentColor" opacity=".72" />
    <circle cx="350" cy="47.8" r="2.5" fill="var(--warning)" opacity=".8" />
    <circle cx="421" cy="15" r="2.6" fill="currentColor" opacity=".68" />
    <Bot transform="translate(144 26) scale(.79)" color="var(--project-teal)" />
    <Bot transform="translate(226 45) scale(.74)" color="var(--warning)" />
    <Bot transform="translate(300 27) scale(.95)" color="var(--accent)" />
    <Bot transform="translate(384 32) scale(.76)" color="var(--status-running)" />
  </svg>
}

export function OverviewHeader({ now, counts, quiet }: { now: number; counts?: Overview['counts']; quiet?: boolean }) {
  const summary = counts && [
    counts.mine > 0 && t('OverviewStream.waiting', { count: counts.mine }),
    counts.unread > 0 && t('RequestPopup.newReplies', { count: counts.unread }),
    counts.running > 0 && t('OverviewStream.running', { count: counts.running })
  ].filter(Boolean).join(' · ')
  return <header className="overview-header">
    <h2><span className="overview-emblem"><DashboardIcon /></span>{t('OverviewEntry.overview_1276')}</h2>
    {summary && <p className="visually-hidden">{summary}</p>}
    {quiet && <span className="overview-clear">{t('OverviewStream.nothingWaiting')}</span>}
    <AgentLinks />
    <span className="overview-date">
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
        <rect x="2.5" y="4" width="15" height="14" rx="3" />
        <path d="M6 2v4m8-4v4M3 8.5h14M6 12h1m2.5 0h1m2.5 0h1m-8 3h1m2.5 0h1" />
      </svg>
      {dayWithWeekday(new Date(now))}
    </span>
    {counts && canOpenOverviewWindow() && <button type="button" className="tool-button" aria-label={t('OverviewStream.ownWindow')} data-tooltip={t('OverviewStream.ownWindow')}
      onClick={() => void openOverviewWindow().then((opened) => { if (!opened) showError(t('PanelWindow.openFailed')) })}><PopOutIcon /></button>}
  </header>
}
