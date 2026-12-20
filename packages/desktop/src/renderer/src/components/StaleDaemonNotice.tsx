import { useEffect, useState } from 'react'
import { askConfirm } from '../confirm-dialog'
import { t } from '../i18n'
import { describeBlocker } from '../blocker-label'
import { useCore } from '../core-store'
import { appVersion } from '../desktop-bridge'
import { leftoverName, replaceStaleDaemon, useStaleDaemon } from '../stale-daemon-state'
import { WarningIcon } from './icons'

export function StaleDaemonNotice() {
  const state = useStaleDaemon((s) => s.state)
  const name = leftoverName(state)
  const [current, setCurrent] = useState<string | null>(null)
  useEffect(() => { void appVersion().then(setCurrent) }, [])
  if (!state?.stale) return null
  // A different version is the common case after an update with work still running; the
  // folder-attribution wording fits only a same-version leftover.
  const otherVersion = state.version !== null && current !== null && state.version !== current
  const replace = async () => {
    if (state.busy) {
      const { terminals, conversations, tasks } = useCore.getState()
      const rows = state.blockers.map((blocker) => describeBlocker(blocker, { terminals, conversations, tasks }))
      const content = rows.length > 0 && <ul className="update-blockers">{rows.map(({ sessionId, label }) => <li key={sessionId}><span className="update-blocker-label">{label}</span></li>)}</ul>
      if (!(await askConfirm({ message: t('StaleDaemon.confirmStop'), content, confirm: t('StaleDaemon.confirmAction'), danger: true }))) return
      await replaceStaleDaemon(state.blockers.map(({ sessionId }) => sessionId))
      return
    }
    await replaceStaleDaemon()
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
