import { useId, useState, type FormEvent, type ReactElement, type ReactNode } from 'react'
import { BackendLocation, type ConnectedHost, type HostChange } from '../../../shared/backend-location'
import { hostLabel, hostLevel, hostStatus, sameComputer } from '../backend-location-labels'
import { allowSharedStorage, canConnect, connectServer, elsewhere, forgetServer, isLastOn, readHostPlaces, renameServer, switchHost, useBackendLocation } from '../backend-location-state'
import { askConfirm } from '../confirm-dialog'
import { HostScope } from '../host-scope'
import { t, tr } from '../i18n'
import { useHostsToChoose } from '../host-choice'
import { findSavedHost, settleNewWorkHost, useNewWorkHosts } from '../new-work-host'
import { problemContent } from './BackendLocationProblem'
import { BackendAutostartSettings } from './BackendAutostartSettings'
import { SupportActions } from './ContactAuthor'
import { CopyableCommand } from './CopyableCommand'
import { HostPicker } from './HostPicker'
import { ChevronDownIcon, PlusIcon, RefreshIcon, WarningIcon } from './icons'
import { HostIcon } from './HostIcon'
import { StatusDot } from './RowStatus'
import { SettingsRow, Toggle } from './SettingsControls'
import { SshStartupSteps, useSshStartup } from './SshConnectionStatus'

// 设置 → 工作区 → 运行位置: every host there is, each switched on by itself. See docs/WSL.md and
// docs/REMOTE.md.

// Why a change was not made; null for one that was.
export function changeProblem(result: HostChange): string | null {
  switch (result) {
    case 'done': return null
    case 'last': return t('BackendLocation.keepOneOn')
    case 'full': return t('BackendLocation.serversFull')
    case 'unavailable': return t('BackendLocation.unavailable')
    case 'failed': return t('BackendLocation.changeFailed')
  }
}

// The server as typed: what ssh takes as a destination, or null with why not.
export function sshDestination(typed: string): string | null {
  const parsed = BackendLocation.safeParse({ kind: 'ssh', host: typed.trim() })
  return parsed.success && parsed.data.kind === 'ssh' ? parsed.data.host : null
}

// Empty where the app cannot connect anywhere else; the page lists the section only where it can.
export function BackendLocationSettings(): ReactElement {
  const { hosts, places, reading } = useBackendLocation((s) => s)
  if (!elsewhere(hosts, places)) return <></>
  const wsl = places?.wsl ?? 'no'
  const recheck = (
    <button type="button" className="button" disabled={reading} onClick={() => void readHostPlaces()}>
      {reading ? t('BackendLocation.rechecking') : t('BackendLocation.recheck')}
    </button>
  )
  return (
    <>
      <div className="agent-list backend-location-list">
        <div className="agent-list-head">
          <div className="backend-location-requirements">
            {wsl !== 'no' && <p className="settings-row-description">{t('BackendLocation.requirementsWsl')}</p>}
            {places?.ssh && <p className="settings-row-description">{t('BackendLocation.requirementsSsh')}</p>}
          </div>
          {wsl !== 'no' && (
            <button type="button" className="icon-button agent-list-refresh" disabled={reading} aria-label={t('BackendLocation.recheck')} title={t('BackendLocation.recheck')} onClick={() => void readHostPlaces()}>
              <RefreshIcon />
            </button>
          )}
        </div>
        {hosts.map((host) => <HostRow key={host.key} host={host} last={isLastOn(hosts, host)} distrosKnown={wsl === 'listed'} />)}
      </div>
      {wsl === 'unlisted' && <div className="backend-location-block"><p>{t('BackendLocation.unlisted')}</p><div>{recheck}</div></div>}
      {wsl === 'listed' && !hosts.some(({ distro }) => distro !== null) && (
        <div className="backend-location-block">
          <p>{t('BackendLocation.noDistros')}</p>
          <CopyableCommand command="wsl --install" />
          <div>{recheck}</div>
        </div>
      )}
      {places?.ssh && <ConnectServer />}
      <NewWorkHost />
    </>
  )
}

// One line that says how the host fares and switches it; the rest folds below, open by itself for one
// that did not start.
function HostRow({ host, last, distrosKnown }: { host: ConnectedHost; last: boolean; distrosKnown: boolean }) {
  const labelId = useId()
  const bodyId = useId()
  const asked = useBackendLocation((s) => s.open === host.key)
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { location, distro } = host
  const label = hostLabel(host)
  const missing = location.kind === 'wsl' && distro === null && distrosKnown
  const meta = location.kind === 'ssh'
    ? host.name && location.host
    : location.kind === 'wsl'
      ? missing ? t('BackendLocation.distroMissing') : distro?.version === 1 ? t('BackendLocation.distroWsl1') : distro?.isDefault ? t('BackendLocation.distroDefault') : null
      : null
  const foldable = location.kind === 'ssh' || host.problem !== null || host.mismatch !== null || host.browserProblem !== undefined || host.sameAs !== undefined || (location.kind === 'wsl' && host.on)
  const open = foldable && (asked || (expanded ?? (host.state === 'failed' || host.sameAs !== undefined)))
  const toggle = () => {
    if (!foldable) return
    setExpanded(!open)
    if (asked) useBackendLocation.setState({ open: null })
  }
  const run = async (change: Promise<HostChange>) => {
    setError(null)
    setError(changeProblem(await change))
  }
  const problem = host.problem && problemContent(host.problem, host)
  const locked = host.on ? last : !canConnect(host)
  return (
    <div className="agent-item" data-off={!host.on || undefined} data-open={open || undefined}>
      <div className="agent-item-main" onClick={(event) => { if (!(event.target instanceof Element) || !event.target.closest('button, a, input, label')) toggle() }}>
        <span className="agent-row-icon" aria-hidden="true"><HostIcon kind={location.kind} /></span>
        <div className="agent-item-text">
          <div className="agent-row-head">
            <span id={labelId} className="settings-row-label">{label}</span>
            {host.version && <span className="agent-row-version mono">{host.version}</span>}
          </div>
          <StatusDot status={{ text: hostStatus(host), level: hostLevel(host) }} meta={meta && <span className="backend-location-meta">{meta}</span>} />
        </div>
        <div className="agent-item-actions">
          {host.state === 'failed' && problem?.retry !== false && (
            <button type="button" className="button" onClick={() => void run(switchHost(host.key, true))}>{t('BackendLocation.retry')}</button>
          )}
          <Toggle
            labelId={labelId}
            checked={host.on}
            disabled={locked}
            title={host.on && last ? t('BackendLocation.keepOneOn') : undefined}
            onChange={(on) => void run(switchHost(host.key, on))}
          />
          {foldable && (
            <button type="button" className="icon-button agent-item-disclosure" aria-expanded={open} aria-controls={bodyId} aria-label={t('BackendLocation.details', { host: label })} title={t('BackendLocation.details', { host: label })} onClick={toggle}>
              <ChevronDownIcon />
            </button>
          )}
        </div>
      </div>
      {error && <p className="backend-location-error" role="status">{error}</p>}
      {foldable && (
        <div id={bodyId} className="agent-item-body backend-location-body" hidden={!open}>
          {open && <HostDetails host={host} last={last} run={run} />}
        </div>
      )}
    </div>
  )
}

function HostDetails({ host, last, run }: { host: ConnectedHost; last: boolean; run: (change: Promise<HostChange>) => Promise<void> }) {
  const startup = useSshStartup(host.key)
  const { location } = host
  const label = hostLabel(host)
  const problem = host.problem && problemContent(host.problem, host)
  const same = sameComputer(host)
  const shares = location.kind === 'ssh' && location.allowSharedStorage === true
  const setShared = async (allow: boolean) => {
    if (allow && !await askConfirm({ message: t('BackendLocation.confirmSharedStorage', { host: label }), confirm: t('BackendLocation.acceptSharedStorage') })) return
    await run(allowSharedStorage(host.key, allow))
  }
  const remove = async () => {
    if (!await askConfirm({ message: t('BackendLocation.confirmRemoveServer', { host: label }), confirm: t('BackendLocation.removeServer'), danger: true })) return
    await run(forgetServer(host.key))
  }
  return (
    <>
      {startup && host.on && host.state !== 'up' && same === null && <SshStartupSteps progress={startup} />}
      {problem && (
        <div className="backend-location-block backend-location-problem" role="alert">
          <p className="backend-location-problem-title"><WarningIcon />{problem.title}</p>
          {problem.body}<SupportActions error={problem.title} />
          {problem.acceptSharedStorage && (
            <div><button type="button" className="button" onClick={() => void setShared(true)}>{t('BackendLocation.acceptSharedStorage')}</button></div>
          )}
        </div>
      )}
      {host.interruption !== undefined && (
        <Warning text={t('HostNotice.stillOutOfReach')}><pre className="backend-location-detail">{host.interruption}</pre></Warning>
      )}
      {host.mismatch ? (
        <Warning text={host.mismatch === 'app' ? t('BackendLocation.mismatchApp') : t('BackendLocation.mismatchBackend')} />
      ) : host.newer && host.version && <Warning text={t('BackendLocation.newerBackend', { version: host.version })} />}
      {same !== null && <Warning text={t('HostNotice.sameComputerDetails', { host: same })} />}
      {host.browserProblem !== undefined && <Warning text={t('HostNotice.noBrowserDetails', { detail: host.browserProblem })} />}
      {location.kind === 'ssh' && <ServerName key={host.name} host={host} run={run} />}
      {/* Asked of only once a server has reported it, so the others are not asked about it up front. */}
      {shares && (
        <SettingsRow
          label={t('BackendLocation.allowSharedStorage')}
          description={tr('BackendLocation.allowSharedStorageDescription', { host: <code>{location.host}</code> })}
          control={(labelId) => <Toggle labelId={labelId} checked onChange={(allow) => void setShared(allow)} />}
        />
      )}
      {location.kind === 'ssh' && host.state === 'up' && <HostScope host={host.key}><BackendAutostartSettings /></HostScope>}
      {location.kind !== 'local' && host.on && <p className="settings-row-description">{t('BackendLocation.notYet')}</p>}
      {location.kind === 'ssh' && (
        <div className="backend-location-connect-actions">
          <button type="button" className="button danger" disabled={host.on && last} title={host.on && last ? t('BackendLocation.keepOneOn') : undefined} onClick={() => void remove()}>{t('BackendLocation.removeServer')}</button>
        </div>
      )}
    </>
  )
}

function Warning({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="backend-location-block backend-location-problem" role="status">
      <p className="backend-location-problem-title"><WarningIcon />{text}</p>
      {children}
    </div>
  )
}

function ServerName({ host, run }: { host: ConnectedHost; run: (change: Promise<HostChange>) => Promise<void> }) {
  const [draft, setDraft] = useState(host.name ?? '')
  const changed = draft.trim() !== (host.name ?? '')
  const save = (event: FormEvent) => {
    event.preventDefault()
    if (changed) void run(renameServer(host.key, draft.trim()))
  }
  return (
    <form onSubmit={save}>
      <SettingsRow
        label={t('BackendLocation.serverName')}
        control={() => (
          <>
            <input
              className="input backend-location-connect-input"
              aria-label={t('BackendLocation.serverName')}
              spellCheck={false}
              maxLength={60}
              placeholder={host.location.kind === 'ssh' ? host.location.host : undefined}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            {changed && <button type="submit" className="button">{t('BackendLocation.save')}</button>}
          </>
        )}
      />
    </form>
  )
}

// Where new things start when nothing they were asked for from says.
function NewWorkHost() {
  const settled = useNewWorkHosts((s) => s.settled)
  const hosts = useHostsToChoose()
  if (hosts.length < 2) return null
  return (
    <div className="settings-card new-work-host">
      <SettingsRow
        label={t('HostChoice.newWorkOn')}
        description={t('HostChoice.newWorkOnDescription')}
        control={() => <HostPicker automatic label={t('HostChoice.newWorkOn')} value={findSavedHost(settled, hosts.map(({ key }) => key))} onChange={settleNewWorkHost} size="large" align="end" />}
      />
    </div>
  )
}

function ConnectServer() {
  const [asking, setAsking] = useState(false)
  const [typed, setTyped] = useState('')
  const [name, setName] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const destination = sshDestination(typed)
  if (!asking) {
    return (
      <button type="button" className="button backend-location-add" onClick={() => setAsking(true)}><PlusIcon />{t('BackendLocation.addServer')}</button>
    )
  }
  const close = () => {
    setAsking(false)
    setTyped('')
    setName('')
    setError(null)
  }
  const connect = async (event: FormEvent) => {
    event.preventDefault()
    if (!destination || connecting) return
    setConnecting(true)
    setError(null)
    const failed = changeProblem(await connectServer(destination, name.trim()))
    setConnecting(false)
    if (failed) return setError(failed)
    close()
    // How it gets on is in its row.
    useBackendLocation.setState({ open: `ssh:${destination}` })
  }
  return (
    <form className="backend-location-connect" onSubmit={(event) => void connect(event)}>
      <p className="settings-row-description">{t('BackendLocation.connectDoes')}</p>
      <SettingsRow
        label={t('BackendLocation.sshHost')}
        description={typed.trim() && !destination ? t('BackendLocation.sshHostInvalid') : t('BackendLocation.sshHostDescription')}
        control={() => (
          <input
            className="input mono backend-location-connect-input"
            aria-label={t('BackendLocation.sshHost')}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoFocus
            placeholder="user@example.com"
            maxLength={255}
            value={typed}
            disabled={connecting}
            onChange={(event) => setTyped(event.target.value)}
          />
        )}
      />
      <SettingsRow
        label={t('BackendLocation.serverName')}
        description={t('BackendLocation.serverNameDescription')}
        control={() => (
          <input
            className="input backend-location-connect-input"
            aria-label={t('BackendLocation.serverName')}
            spellCheck={false}
            maxLength={60}
            placeholder={destination ?? ''}
            value={name}
            disabled={connecting}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      />
      <div className="backend-location-connect-actions">
        <button type="button" className="button ghost" onClick={close}>{t('BackendLocation.cancel')}</button>
        <button type="submit" className="button" disabled={!destination || connecting}>{t('BackendLocation.connect')}</button>
      </div>
      {error && <p className="backend-location-connect-error" role="status">{error}</p>}
    </form>
  )
}
