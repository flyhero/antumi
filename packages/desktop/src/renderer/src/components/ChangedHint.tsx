import type { HostKey } from '../../../shared/backend-location'
import { hostName } from '../host-links'
import { useHostKey } from '../host-scope'
import { t } from '../i18n'
import './host-picker.css'

// Beside a chip that a change of host set to something else, as what it held is not on the new one:
// what it is now, for as long as the user has not touched it.
export function ChangedHint({ now, was }: { now: string; was: string }) {
  const host = hostName(useHostKey())
  return <span className="host-changed" role="status" title={t('HostChoice.changedBecause', { host, was, value: now })}>{t('HostChoice.changedTo', { value: now })}</span>
}

// The projects, which nothing stands in for: the user is asked for them again.
export function ProjectsHint({ was, all }: { was: string; all: boolean }) {
  const host = hostName(useHostKey())
  return <span className="host-changed" role="status" title={t('HostChoice.projectGone', { host, was })}>{all ? t('HostChoice.chooseProject') : t('HostChoice.projectsPartly', { was })}</span>
}

export const leftNote = (host: HostKey, names: readonly string[]): string => t('HostChoice.left', { host: hostName(host), names: names.join(t('labels.listSeparator')) })
