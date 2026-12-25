import { hostName, useHostLinks } from '../host-links'
import { showEveryHost, showHost, useShownHosts, type HostFilter, type ShownHosts } from '../host-filter'
import { t } from '../i18n'
import { labelValue } from '../text-punctuation'
import { PickerShell } from './ChatPicker'
import { MenuCheckboxItem } from './ContextMenu'
import { hostColor } from '../host-colors'

// What a filter comes to: every computer, the one it leaves, or how many of them.
export function shownHostsText({ hosts, shown, narrowed }: ShownHosts): string {
  const [first] = shown
  if (!narrowed || !first) return t('HostMark.allComputers')
  return shown.length === 1 ? hostName(first) : t('HostFilter.some', { shown: shown.length, total: hosts.length })
}

// The computers to check, in whichever menu they stand. The menu stays open, for more than one to be
// changed; the last one shown cannot be left out too.
export function HostFilterItems({ filter, onChange }: { filter: HostFilter; onChange?: () => void }) {
  const of = useShownHosts(filter)
  return <>
    <MenuCheckboxItem label={t('HostMark.allComputers')} checked={!of.narrowed} onSelect={() => { showEveryHost(filter); onChange?.() }} />
    <div className="menu-separator" role="separator" />
    {of.hosts.map((host) => {
      const checked = of.shown.includes(host)
      return <MenuCheckboxItem key={host} label={hostName(host)} icon={<span className="host-mark-dot" data-project-color={hostColor(host)} aria-hidden="true" />} checked={checked} disabled={checked && of.shown.length === 1}
        onSelect={() => { showHost(filter, of, host, !checked); onChange?.() }} />
    })}
  </>
}

// Which of several computers a list shows; nothing where there is one.
export function HostFilterPicker({ filter, onChange }: { filter: HostFilter; onChange?: () => void }) {
  const of = useShownHosts(filter)
  useHostLinks((links) => links)
  const [first] = of.shown
  if (of.hosts.length < 2) return null
  const text = shownHostsText(of)
  const label = t('HostMark.computer')
  return (
    <PickerShell label={label} spoken={labelValue(label, text)} disabled={false} align="start" placement="below" size="large"
      value={of.narrowed && of.shown.length === 1 && first ? <><span className="chat-picker-icon" aria-hidden="true"><span className="host-mark-dot" data-project-color={hostColor(first)} /></span>{text}</> : text}>
      {() => <>
        <div className="chat-picker-heading">{label}</div>
        <HostFilterItems filter={filter} onChange={onChange} />
      </>}
    </PickerShell>
  )
}
