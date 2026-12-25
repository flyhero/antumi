import { useEffect, useState } from 'react'
import { askConfirm } from '../confirm-dialog'
import { t } from '../i18n'
import { describeBlocker } from '../blocker-label'
import type { HostDaemonBuild } from '../../../shared/daemon-build'
import { appVersion } from '../desktop-bridge'
import { leftoverName, replaceStaleDaemon, useStaleDaemon } from '../stale-daemon-state'
import { WarningIcon } from './icons'
import { coreOf } from '../hosts'

// One for each host whose daemon is left over from another build.
export function StaleDaemonNotice() {
  const builds = useStaleDaemon((s) => s.builds)
  const [current, setCurrent] = useState<string | null>(null)
  useEffect(() => { void appVersion().then(setCurrent) }, [])
  return <>{builds.filter(({ state }) => state.stale).map(({ host, state }) => <LeftoverDaemon key={host} host={host} state={state} current={current} />)}</>
}

function LeftoverDaemon({ host, state, current }: HostDaemonBuild & { current: string | null }) {
  const name = leftoverName(state)
  // A different version is the common case after an update with work still running; the
  // folder-attribution wording fits only a same-version leftover.
  const otherVersion = state.version !== null && current !== null && state.version !== current
  const replace = async () => {
    if (state.busy) {
      const { terminals, conversations, tasks } = coreOf(host).getState()
      const rows = state.blockers.map((blocker) => describeBlocker(blocker, { terminals, conversations, tasks }))
      const content = rows.length > 0 && <ul className="update-blockers">{rows.map(({ sessionId, label }) => <li key={sessionId}><span className="update-blocker-label">{label}</span></li>)}</ul>
      if (!(await askConfirm({ message: t('StaleDaemon.confirmStop'), content, confirm: t('StaleDaemon.confirmAction'), danger: true }))) return
      await replaceStaleDaemon(host, state.blockers.map(({ sessionId }) => sessionId))
      return
    }
    await replaceStaleDaemon(host)
  }
  return (
    <div className="backend-location-notice stale-daemon-notice" role="status">
      <div className="backend-location-notice-open">
        <WarningIcon />
        <span>
          {otherVersion
            ? t('StaleDaemon.noticeVersion', { version: state.version, current })
            : name ? t('StaleDaemon.notice', { bundle: name }) : t('StaleDaemon.noticeUnknown')}
          {' '}
          {state.busy ? t('StaleDaemon.busy') : t('StaleDaemon.idle')}
        </span>
        <button type="button" className="environment-notice-action" onClick={() => void replace()}>{t('StaleDaemon.replaceNow')}</button>
      </div>
    </div>
  )
}
