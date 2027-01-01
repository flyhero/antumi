import { closeOverviewWindow, openOverviewWindow } from '../desktop-bridge'
import { t } from '../i18n'
import { showError } from '../window-store'
import { OverviewHeader } from './OverviewHeader'
import { PopOutIcon } from './icons'

// The main window's overview page while the overview has a window of its own, which may be on
// another screen: opening it must not look as if nothing happened.
export function OverviewAway() {
  return (
    <section className="worktrees-page overview-page" aria-label={t('OverviewEntry.overview_1276')}>
      <OverviewHeader now={Date.now()} />
      <div className="overview-quiet" role="status">
        <span className="overview-quiet-mark overview-away-mark" aria-hidden="true"><PopOutIcon /></span>
        <h3>{t('OverviewStream.away')}</h3>
        <p className="muted">{t('OverviewStream.awayHint')}</p>
        <div className="overview-away-actions">
          <button type="button" className="button primary" onClick={() => void openOverviewWindow().then((opened) => { if (!opened) showError(t('PanelWindow.openFailed')) })}>{t('OverviewStream.showWindow')}</button>
          <button type="button" className="button" onClick={closeOverviewWindow}>{t('OverviewStream.bringBack')}</button>
        </div>
      </div>
    </section>
  )
}
