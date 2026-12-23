import { useEffect, useState } from 'react'
import { RpcError, type BackendAutostart } from '@antumi/protocol'
import { useCore } from '../core-store'
import { t } from '../i18n'
import { CopyableCommand } from './CopyableCommand'
import { SettingsRow, Toggle } from './SettingsControls'

type Problem = 'denied' | 'failed'

// Whether the server's backend starts again by itself when the server does (docs/REMOTE.md).
export function BackendAutostartSettings() {
  const rpc = useCore((state) => state.rpc)
  const [status, setStatus] = useState<BackendAutostart | null>(null)
  const [saving, setSaving] = useState(false)
  const [turnedOff, setTurnedOff] = useState(false)
  const [problem, setProblem] = useState<Problem | null>(null)
  useEffect(() => {
    setStatus(null)
    if (!rpc?.features.includes('backend-autostart')) return
    let left = false
    void rpc.call('system.backendAutostart', {}).then((read) => { if (!left) setStatus(read) }, () => {})
    return () => { left = true }
  }, [rpc])
  if (!rpc || !status) return null

  const set = async (enabled: boolean) => {
    if (saving) return
    setSaving(true)
    setProblem(null)
    setTurnedOff(false)
    try {
      const next = await rpc.call('system.setBackendAutostart', { enabled })
      setStatus(next)
      setTurnedOff(!enabled && next.lingering)
    } catch (error) {
      setProblem(error instanceof RpcError && error.reason === 'backend-autostart-linger' ? 'denied' : 'failed')
    } finally {
      setSaving(false)
    }
  }
  return <BackendAutostartRows status={status} saving={saving} problem={problem} turnedOff={turnedOff} onChange={(enabled) => void set(enabled)} />
}

export function BackendAutostartRows({ status, saving = false, problem = null, turnedOff = false, onChange }: {
  status: BackendAutostart
  saving?: boolean
  problem?: Problem | null
  // Just turned off, with what it was allowed left in place.
  turnedOff?: boolean
  onChange: (enabled: boolean) => void
}) {
  return (
    <>
      <SettingsRow
        label={t('BackendAutostart.label')}
        description={status.supported ? t('BackendAutostart.description') : t('BackendAutostart.unsupported')}
        control={(labelId) => (
          <Toggle labelId={labelId} checked={status.enabled} disabled={saving || !status.supported} onChange={onChange} />
        )}
      />
      {problem === 'failed' && <p className="backend-location-block" role="alert" data-failed="true">{t('BackendAutostart.failed')}</p>}
      {problem === 'denied' && (
        <div className="backend-location-block" role="alert">
          <p>{t('BackendAutostart.denied')}</p>
          <CopyableCommand command={`sudo loginctl enable-linger ${status.user}`} />
        </div>
      )}
      {status.enabled && !status.lingering && <p className="backend-location-block" role="status">{t('BackendAutostart.notLingering')}</p>}
      {turnedOff && (
        <div className="backend-location-block" role="status">
          <p>{t('BackendAutostart.turnedOff')}</p>
          <CopyableCommand command="loginctl disable-linger" />
        </div>
      )}
    </>
  )
}
