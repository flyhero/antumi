import { localized, t } from '../i18n'
import { useSeveralHosts } from '../host-links'
import { useHosts } from '../host-scope'
import { type RoutinesTab, setRoutinesOpen, useWindow } from '../window-store'
import { RoutinesSection } from './RoutinesSection'
import { SchedulesPanel } from './SchedulesPanel'
import './agent-profiles.css'

const TABS: ReadonlyArray<{ value: RoutinesTab; label: string }> = localized(() => ([{ value: 'routines', label: t('RoutinesEntry.scheduled') }, { value: 'schedules', label: t('OverviewView.schedules') }]))

// What runs later without anyone there: the routines that run again and again, and beside them the
// reservations (预约) that run once, each on a tab of its own. The tabs sit above the page as the
// agents' do, so the sidebar's pages switch alike.
export function RoutinesView() {
  // A computer out of reach still has its reservations to read.
  const several = useSeveralHosts()
  const schedulesSupported = useHosts((s) => s.rpc ? s.rpc.features.includes('schedules') : several && s.schedules.length > 0).some(({ value }) => value)
  const chosen = useWindow((s) => s.routinesTab)
  const tab = schedulesSupported ? chosen : 'routines'
  return (
    <section className="agents-hub">
      {schedulesSupported && (
        <nav className="agents-tabs" aria-label={t('RoutinesEntry.scheduled')}>
          <div className="agents-tabs-inner">
            {TABS.map((each) => (
              <button key={each.value} type="button" className="button ghost" aria-pressed={tab === each.value} onClick={() => setRoutinesOpen(true, each.value)}>{each.label}</button>
            ))}
          </div>
        </nav>
      )}
      <section className="worktrees-page routines-page" aria-label={TABS.find((each) => each.value === tab)?.label}>
        {tab === 'schedules' ? <SchedulesPanel /> : <RoutinesSection />}
      </section>
    </section>
  )
}
