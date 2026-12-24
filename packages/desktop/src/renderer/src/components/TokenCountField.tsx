import { useId, useState } from 'react'
import { t } from '../i18n'

// A token count the user may leave blank, saved on its own button. Key it by its saved value.
export function TokenCountField({ label, description, tokens, min, max, placeholder, onSave }: {
  label: string
  description: string
  tokens: number | null
  min: number
  max: number
  placeholder: string
  onSave: (tokens: number | null) => Promise<unknown>
}) {
  const id = useId()
  const saved = tokens === null ? '' : String(tokens)
  const [draft, setDraft] = useState(saved)
  const [saving, setSaving] = useState(false)
  return (
    <form className="agent-install-actions" onSubmit={async (event) => {
      event.preventDefault()
      if (saving || draft === saved) return
      setSaving(true)
      try {
        await onSave(draft === '' ? null : Number(draft))
      } finally {
        setSaving(false)
      }
    }}>
      <label className="settings-number">
        <span>{label}</span>
        <input className="input" type="number" min={min} max={max}
          step={1} placeholder={placeholder} aria-describedby={id} disabled={saving} value={draft}
          onChange={(event) => setDraft(event.target.value)} />
        <span>tokens</span>
      </label>
      <button type="submit" className="button" disabled={saving || draft === saved}>{t('ChatCommandSettings.save', { value1: '' })}</button>
      <p className="settings-row-description" id={id}>{description}</p>
    </form>
  )
}
