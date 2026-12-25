import { useEffect, useId, useState } from 'react'
import { AGENT_START_TIMEOUT_MAX, AGENT_START_TIMEOUT_MIN, type AgentKind } from '@antumi/protocol'
import { setChatSettings, useCore, useHostKey } from '../core-store'
import { t } from '../i18n'
import { useHostPlace } from '../host-place'

// How long this agent's start may take before it counts as failed, in the agent's runtime dialog.
// Empty follows the adapter's own wait; a core without the setting leaves the field out of its settings.
export function StartupTimeoutControl({ kind }: { kind: AgentKind }) {
  const at = useHostPlace()
  const host = useHostKey()
  const labelId = useId()
  const timeouts = useCore((s) => s.chatSettings?.agentStartTimeoutSeconds)
  const value = timeouts?.[kind]
  const [draft, setDraft] = useState(value === undefined ? '' : String(value))
  const [saving, setSaving] = useState(false)
  useEffect(() => { setDraft(value === undefined ? '' : String(value)) }, [value])
  if (!timeouts) return null
  const save = async (raw: string) => {
    const text = raw.trim()
    const seconds = text === '' ? null : Number(text)
    if (seconds !== null && (!Number.isInteger(seconds) || seconds < AGENT_START_TIMEOUT_MIN || seconds > AGENT_START_TIMEOUT_MAX)) {
      setDraft(value === undefined ? '' : String(value))
      return
    }
    if ((seconds ?? undefined) === value) return
    setSaving(true)
    try { await setChatSettings(host, { agentStartTimeoutSeconds: { [kind]: seconds } }) } finally { setSaving(false) }
  }
  return (
    <div>
      <div className="agent-install-actions">
        <span id={labelId} className="settings-row-description">{t('InstalledAgentsSettings.startupTimeout')}</span>
        <label className="settings-number">
          <input className="input" type="number" min={AGENT_START_TIMEOUT_MIN} max={AGENT_START_TIMEOUT_MAX} step={5}
            aria-labelledby={labelId} placeholder={t('InstalledAgentsSettings.startupTimeoutDefault')} disabled={saving} value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={(event) => void save(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() } }} />
          <span>{t('InstalledAgentsSettings.startupTimeoutSeconds')}</span>
        </label>
      </div>
      <p className="settings-row-description">{t('InstalledAgentsSettings.startupTimeoutHint', at)}</p>
    </div>
  )
}
