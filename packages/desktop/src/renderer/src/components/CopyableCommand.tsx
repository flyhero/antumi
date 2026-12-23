import { t } from '../i18n'
import { CopyButton } from './CopyButton'

// A command the user runs on the backend's machine.
export function CopyableCommand({ command }: { command: string }) {
  return (
    <span className="backend-location-command">
      <code>{command}</code>
      <CopyButton text={command} label={t('InstalledAgentsSettings.copyCommand')} />
    </span>
  )
}
