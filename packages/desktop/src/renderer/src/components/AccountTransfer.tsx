import { useRef, useState, type ComponentType, type ReactNode } from 'react'
import { agentDescriptor, type AgentAccount, type AgentKind } from '@antumi/protocol'
import {
  accountListJSON, accountListStatus, destination, entryKey, exportableAccounts, MAX_ACCOUNT_ROWS,
  readAccountFiles, type AccountDestination, type AccountListEntry, type AccountListError, type AccountPreview
} from '../account-list'
import { addAccount, renameAccount, useAccountBrowserSignInEditions, useAccountKeysSupported, useCore, useHostKey } from '../core-store'
import { getLocale, t } from '../i18n'
import { agentLabel } from '../labels'
import { ChatPicker } from './ChatPicker'

type Flow = { kind: 'key' } | { kind: 'browser'; id: string } | { kind: 'terminal'; id: string; terminalId: string }
export type AccountPromptProps = {
  entry: AccountListEntry
  flow: Flow
  close: () => void
  added: (id: string) => void
}
type Props = { agents: AgentKind[]; accounts: AgentAccount[]; Prompt: ComponentType<AccountPromptProps> }

function save(entries: AccountListEntry[]) {
  const blob = new Blob([accountListJSON(entries)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `antumi-accounts-${new Date().toISOString().slice(0, 10)}.json`
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function service(entry: AccountDestination) {
  const { agent, site, edition } = destination(entry)
  const descriptor = agentDescriptor(agent, getLocale())
  const variant = descriptor.accountSites?.find((each) => each.id === site)
    ?? descriptor.accountKeys?.editions.find((each) => each.id === edition)
  return variant ? `${agentLabel(agent)} · ${variant.label}` : agentLabel(agent)
}

function sources(agent: AgentKind): AccountDestination[] {
  const descriptor = agentDescriptor(agent)
  return descriptor.accountSites?.map(({ id }) => ({ agent, site: id }))
    ?? descriptor.accountKeys?.editions.map(({ id }) => ({ agent, edition: id }))
    ?? [{ agent }]
}

function Identity({ entry, children }: { entry: AccountListEntry; children?: ReactNode }) {
  return <span className="settings-row-text">
    <bdi className="settings-row-label">{entry.email ?? entry.label}</bdi>
    <span className="settings-row-description">{service(entry)}{entry.email && entry.label && <> · <bdi>{entry.label}</bdi></>}</span>
    {children}
  </span>
}

// A changed label must be reviewed again, even for an address that was already checked.
function selectionKey(entry: AccountListEntry) {
  return JSON.stringify(entry)
}

function ExportList({ accounts }: { accounts: AgentAccount[] }) {
  const { entries, skipped, duplicates } = exportableAccounts(accounts)
  const [selected, setSelected] = useState(() => new Set<string>())
  const chosen = entries.filter((entry) => selected.has(selectionKey(entry)))
  const all = entries.length === chosen.length
  const full = chosen.length >= MAX_ACCOUNT_ROWS
  return <div className="account-list-panel" role="region" aria-label={t('AccountList.export')}>
    <p className="settings-note">{t('AccountList.exportHint', { skipped, duplicates })}</p>
    {entries.length > 0 && <>
      <div className="account-list-tools">
        <button type="button" className="button ghost" onClick={() => setSelected(new Set(all || full ? [] : entries.slice(0, MAX_ACCOUNT_ROWS).map(selectionKey)))}>
          {all || full ? t('AccountList.clear') : entries.length > MAX_ACCOUNT_ROWS ? t('AccountList.selectFirst') : t('AccountList.selectAll')}
        </button>
        <span className="settings-row-description" role="status">{t('AccountList.selected', { count: chosen.length, total: entries.length })}</span>
        <button type="button" className="button primary" disabled={!chosen.length} onClick={() => save(chosen)}>{t('AccountList.save')}</button>
      </div>
      <ul className="account-list-rows">
        {entries.map((entry) => {
          const key = selectionKey(entry)
          const checked = selected.has(key)
          return <li key={key}>
            <label>
              <input type="checkbox" checked={checked} disabled={!checked && full} onChange={() => {
                // A removed or renamed account returning later must not exceed the selection limit.
                const next = new Set(chosen.map(selectionKey))
                if (checked) next.delete(key)
                else next.add(key)
                setSelected(next)
              }} />
              <Identity entry={entry} />
            </label>
          </li>
        })}
      </ul>
    </>}
  </div>
}

function errorText(result: AccountListError) {
  switch (result.error) {
    case 'read': return t('AccountList.readError')
    case 'size': return t('AccountList.sizeError')
    case 'limit': return t('AccountList.limitError')
    case 'format': return t('AccountList.formatError')
    case 'version': return t('AccountList.versionError')
    case 'entry': return t('AccountList.entryError', { row: result.row })
    case 'noEmail': return t('AccountList.noEmail')
  }
}

function Start({ entry, disabled, start }: {
  entry: AccountListEntry
  disabled: boolean
  start: (method: Flow['kind']) => void
}) {
  const editions = useAccountBrowserSignInEditions(entry.agent)
  const keys = useAccountKeysSupported()
  const { edition } = destination(entry)
  const browser = edition && editions.includes(edition)
  const manual = !browser && agentDescriptor(entry.agent).accountKeys?.only
  if (manual && !keys) return <span className="settings-row-description">{t('AccountList.unavailable')}</span>
  const text = t(manual ? 'AgentAccounts.addWithKey' : browser ? 'AgentAccounts.browserSignIn' : 'AgentAccounts.addAndSignIn')
  return <button type="button" className="button" disabled={disabled}
    aria-label={`${text} · ${service(entry)} · ${entry.email ?? entry.label}`}
    onClick={() => start(manual ? 'key' : browser ? 'browser' : 'terminal')}>{text}</button>
}

function ImportList({ agents, accounts, Prompt }: Props) {
  const host = useHostKey()
  const input = useRef<HTMLInputElement>(null)
  const choices = agents.flatMap(sources)
  const [source, setSource] = useState('')
  const target = choices.find((each) => JSON.stringify(each) === source)
  const [result, setResult] = useState<AccountPreview>()
  const [error, setError] = useState<AccountListError>()
  const [append, setAppend] = useState(false)
  const [busy, setBusy] = useState(false)
  const [started, setStarted] = useState(() => new Map<string, string>())
  const [prompt, setPrompt] = useState<{ entry: AccountListEntry; flow: Flow } | null>(null)
  const flow = prompt?.flow
  const running = useCore((s) => flow?.kind === 'terminal' && s.terminals.some((each) => each.id === flow.terminalId && !each.exited))
  const active = prompt && (prompt.flow.kind !== 'terminal' || running) ? prompt : null
  const disabled = busy || Boolean(active)

  function clear() {
    setResult(undefined)
    setError(undefined)
    setAppend(false)
    setStarted(new Map())
    setPrompt(null)
  }

  async function read(files: File[]) {
    if (disabled) return
    if (!append) clear()
    else setError(undefined)
    setBusy(true)
    try {
      const found = await readAccountFiles(files, target, append ? result : undefined)
      if ('error' in found) setError(found)
      else setResult(found)
    } finally {
      setBusy(false)
    }
  }

  function track(entry: AccountListEntry, id: string) {
    setStarted((previous) => new Map(previous).set(entryKey(entry), id))
  }

  async function start(entry: AccountListEntry, method: Flow['kind']) {
    if (disabled) return
    if (method === 'key') {
      setPrompt({ entry, flow: { kind: 'key' } })
      return
    }
    setBusy(true)
    try {
      // Pass only a descriptor-validated site or edition. The sign-in determines identity.
      const { agent, site, edition } = destination(entry)
      const added = await addAccount(host, agent, null, undefined, site, method === 'browser' ? edition : undefined)
      if (!added) return
      track(entry, added.id)
      if (added.terminalId) setPrompt({ entry, flow: { kind: 'terminal', id: added.id, terminalId: added.terminalId } })
      else if (method === 'browser') setPrompt({ entry, flow: { kind: 'browser', id: added.id } })
    } finally {
      setBusy(false)
    }
  }

  async function applyLabel(agent: AgentKind, id: string, label: string) {
    setBusy(true)
    try {
      await renameAccount(host, agent, id, label)
    } finally {
      setBusy(false)
    }
  }

  function row(entry: AccountListEntry) {
    const key = entryKey(entry)
    const status = accountListStatus(entry, accounts, started.get(key))
    const { agent, label } = entry
    let action: ReactNode
    if (!agents.includes(agent)) {
      action = <span className="settings-row-description">{t('AccountList.unavailable')}</span>
    } else if (active?.entry === entry) {
      action = <span className="settings-row-description" role="status">{active.flow.kind === 'terminal' ? t('AgentAccounts.signInHint') : t('AccountList.inProgress')}</span>
    } else if (status.state === 'existing') {
      action = <span className="settings-row-description">{t('AccountList.existing')}</span>
    } else if (status.state === 'retryBrowser') {
      action = <button type="button" className="button" disabled={disabled} onClick={() => setPrompt({ entry, flow: { kind: 'browser', id: status.id } })}>{t('AgentAccounts.browserSignInAgain')}</button>
    } else if (status.state === 'emailUnknown') {
      action = <span className="settings-row-description" role="status">{t('AccountList.emailUnknown')}</span>
    } else if (status.state === 'unconfirmed') {
      action = <span className="settings-row-description" role="status">{t('InstalledAgentsSettings.signInUnknown')}</span>
    } else if (status.state === 'added') {
      const id = status.nameTarget
      action = id && label
        ? <button type="button" className="button" disabled={disabled} onClick={() => void applyLabel(agent, id, label)}>{t('AccountList.applyLabel')}</button>
        : <span className="environment-pill" data-level="ok">{t('InstalledAgentsSettings.signedIn')}</span>
    } else {
      action = <Start entry={entry} disabled={disabled} start={(method) => void start(entry, method)} />
    }
    return <li key={key}>
      <Identity entry={entry}>{status.state === 'mismatch' && <span className="settings-note warning" role="alert">{t('AccountList.mismatch')}</span>}</Identity>
      {action}
    </li>
  }

  return <div className="account-list-panel" role="region" aria-label={t('AccountList.import')}>
    <div className="account-list-tools">
      <ChatPicker label={t('AccountList.source')} value={target ? source : ''} placeholder="" size="large" placement="below" disabled={disabled}
        options={[
          { value: '', label: t('AccountList.standard') },
          ...choices.map((each) => ({ value: JSON.stringify(each), label: service(each), section: t('AccountList.cockpit') }))
        ]}
        onChange={(value) => { if (!append) clear(); else setError(undefined); setSource(value) }} />
      <input ref={input} hidden type="file" multiple accept=".json,application/json" disabled={disabled} onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (files.length) void read(files)
      }} />
      <button type="button" className="button" disabled={disabled} onClick={() => input.current?.click()}>{t('AccountList.choose')}</button>
      {result && <label className="account-list-append">
        <input type="checkbox" checked={append} disabled={disabled} onChange={(event) => setAppend(event.target.checked)} />
        {t('AccountList.append')}
      </label>}
    </div>
    <p className="settings-note">{target ? t('AccountList.cockpitHint') : t('AccountList.hint')}</p>
    {!target && <details className="account-list-example">
      <summary>{t('AccountList.example')}</summary>
      <pre>{accountListJSON([{ agent: 'codex', email: 'me@example.org', label: 'A' }, { agent: 'claude', email: 'me@example.org' }])}</pre>
    </details>}
    {error && <p className="settings-note danger" role="alert">
      {error.fileNumber ? t('AccountList.fileError', { number: error.fileNumber, reason: errorText(error) }) : errorText(error)}
    </p>}
    {result && <>
      <div className="account-list-tools">
        <span className="settings-row-description" role="status">{t('AccountList.summary', { count: result.entries.length, duplicates: result.duplicates, skipped: result.skipped })}</span>
        <button type="button" className="button ghost" disabled={disabled} onClick={() => save(result.entries)}>{t('AccountList.convert')}</button>
      </div>
      <ul className="account-list-rows">{result.entries.map(row)}</ul>
      {active && <Prompt entry={active.entry} flow={active.flow} close={() => setPrompt(null)} added={(id) => track(active.entry, id)} />}
    </>}
  </div>
}

export function AccountTransfer(props: Props) {
  const [mode, setMode] = useState<'import' | 'export' | null>(null)
  return <div className="account-transfer">
    <div className="account-list-tools">
      <span className="settings-row-label">{t('AccountList.title')}</span>
      <div className="account-list-tools">
        <button type="button" className="button" aria-expanded={mode === 'import'} onClick={() => setMode(mode === 'import' ? null : 'import')}>{t('AccountList.import')}</button>
        <button type="button" className="button" aria-expanded={mode === 'export'} onClick={() => setMode(mode === 'export' ? null : 'export')}>{t('AccountList.export')}</button>
      </div>
    </div>
    {mode === 'import' && <ImportList {...props} />}
    {mode === 'export' && <ExportList accounts={props.accounts.filter((each) => props.agents.includes(each.agent))} />}
  </div>
}
