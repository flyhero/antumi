import type { HostKey } from '../../../shared/backend-location'
import { hostColor } from '../host-colors'
import { hostName, useHostLinks, useInterruptedHosts, useSeveralHosts } from '../host-links'
import { useRowMark, type HeadingMark, type RowMark } from '../host-marks'
import { useHostKey } from '../host-scope'
import { t, useLocale } from '../i18n'
import './host-mark.css'

// Which computer a notice is about, this one too: each has the same of its own, and only the name
// tells two of them apart. Only where there are several.
export function HostMark({ host }: { host?: HostKey }) {
  const shown = useHostKey(host)
  const interrupted = useInterruptedHosts()(shown)
  return useSeveralHosts() ? <Mark host={shown} interrupted={interrupted} /> : null
}

// The same for a page, a panel or something listed, in the line of what else is said of it: by the
// lists' rule, which leaves this computer's out.
export function RowHostMark({ host }: { host?: HostKey }) {
  const shown = useHostKey(host)
  const mark = useRowMark()(shown)
  const interrupted = useInterruptedHosts()(shown)
  return <Mark host={shown} mark={mark} interrupted={interrupted} />
}

// For a setting that stays this computer's whichever one is chosen. Words alone, without a colour: it
// names no computer among the others, only what the choice does not reach.
export function ThisComputerMark({ id }: { id?: string }) {
  useLocale((state) => state.language)
  return <span id={id} className="this-computer-mark" role="img" aria-label={t('HostMark.onlyThisComputer')} title={t('HostMark.onlyThisComputer')}>{t('HostMark.thisComputer')}</span>
}

// The computers something counted is on: the one by the lists' rule, or a dot for each of several.
export function CountHostMark({ hosts }: { hosts: readonly HostKey[] }) {
  const [first, ...others] = new Set(hosts)
  if (!first) return null
  return others.length === 0 ? <RowHostMark host={first} /> : <Mark hosts={[first, ...others]} mark="hosts" />
}

// The computer the bars speak of. That it is out of reach the connection's own line says.
export function BarHostMark() {
  const shown = useHostKey()
  return useRowMark()(shown) === 'name' ? <Mark host={shown} /> : null
}

// Drawn as a list decided for it (host-marks.ts). `interrupted`: the host is out of reach, and what is
// shown is what it last said. `hosts`: all of them, for a group on several.
export function Mark({ mark = 'name', ...of }: { host?: HostKey; hosts?: readonly HostKey[]; mark?: HeadingMark; interrupted?: boolean }) {
  return mark && <Drawn mark={mark} {...of} />
}

const markTitle = (host: HostKey, interrupted: boolean) => interrupted ? t('HostMark.of', { text: t('HostMark.interrupted'), host: hostName(host) }) : hostName(host)

// For a row of one line, which has no room for the name: its colour alone, hollow while it is out of
// reach. The list's density says which of the two shows (host-mark.css).
export function ShortMark({ mark, interrupted }: { mark: RowMark; interrupted: boolean }) {
  const host = useHostKey()
  useHostLinks((links) => links)
  useLocale((state) => state.language)
  if (!mark) return null
  const title = markTitle(host, interrupted)
  return <span className="host-mark-short" role="img" aria-label={title} title={title} data-project-color={hostColor(host)} data-interrupted={interrupted || undefined}><span className="host-mark-dot" aria-hidden="true" /></span>
}

// The mark in the name of a row's own button, where the mark itself is drawn outside of it.
export const spokenMark = (host: HostKey, mark: RowMark, interrupted: boolean) =>
  mark ? ` · ${mark === 'state' ? t('HostMark.interrupted') : markTitle(host, interrupted)}` : ''

export function SpokenMark({ mark, interrupted }: { mark: RowMark; interrupted: boolean }) {
  const host = useHostKey()
  useHostLinks((links) => links)
  useLocale((state) => state.language)
  return mark && <span className="visually-hidden">{spokenMark(host, mark, interrupted)}</span>
}

function Drawn({ host, hosts = [], mark, interrupted = false }: { host?: HostKey; hosts?: readonly HostKey[]; mark: NonNullable<HeadingMark>; interrupted?: boolean }) {
  const shown = useHostKey(host)
  useHostLinks((links) => links)
  useLocale((state) => state.language)
  const state = interrupted && <span className="host-mark-state">{t('HostMark.interrupted')}</span>
  if (mark === 'hosts') {
    const names = hosts.map(hostName).join(t('labels.listSeparator'))
    return <span className="host-mark" role="img" aria-label={names} title={names}><span className="host-mark-of">{hosts.map((each) => <span key={each} className="host-mark-dot" data-project-color={hostColor(each)} aria-hidden="true" />)}</span></span>
  }
  const name = hostName(shown)
  const title = markTitle(shown, interrupted)
  if (mark === 'state') return state && <span className="host-mark" data-interrupted title={title}>{state}</span>
  return <span className="host-mark" data-project-color={hostColor(shown)} data-interrupted={interrupted || undefined} title={title}><span className="host-mark-of"><span className="host-mark-dot" aria-hidden="true" /><span className="host-mark-name">{name}</span></span>{state}</span>
}
