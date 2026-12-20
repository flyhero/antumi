import { useEffect, useId, useRef, useState } from 'react'
import {
  MAX_WEBHOOK_TRIGGERS, type Conversation, type WebhookTrigger, type WebhookTriggerList
} from '@antumi/protocol'
import { useOccludesBrowser } from '../browser-occlusion'
import { askConfirm } from '../confirm-dialog'
import { perform, useCore } from '../core-store'
import { t } from '../i18n'
import { dayAndTime } from '../labels'
import { CopyButton } from './CopyButton'
import { SettingsGroup, SettingsRow, Toggle } from './SettingsControls'
import { CloseIcon, PlusIcon } from './icons'

export function WebhookTriggerSettings() {
  const rpc = useCore((s) => s.rpc)
  const [list, setList] = useState<WebhookTriggerList>({ port: null, triggers: [] })
  const [editing, setEditing] = useState<WebhookTrigger | 'new' | null>(null)
  useEffect(() => {
    if (!rpc) return
    let initial = true
    const off = rpc.on('webhookTriggers.changed', ({ triggers }) => { initial = false; setList(triggers) })
    void perform((client) => client.call('webhookTriggers.list', {})).then((next) => { if (initial && next) setList(next) })
    return () => { initial = false; off() }
  }, [rpc])

  return <>
    <SettingsGroup>
      <SettingsRow label={t('WebhookTrigger.tab')} description={list.triggers.length >= MAX_WEBHOOK_TRIGGERS ? t('WebhookTrigger.limit') : t('WebhookTrigger.description')}
        control={() => <button type="button" className="button" disabled={list.triggers.length >= MAX_WEBHOOK_TRIGGERS} onClick={() => setEditing('new')}>
          <PlusIcon />{t('WebhookTrigger.add')}
        </button>} />
      {list.triggers.map((trigger) => <WebhookTriggerRow key={trigger.id} trigger={trigger} edit={() => setEditing(trigger)} />)}
    </SettingsGroup>
    {editing && <WebhookTriggerDialog trigger={editing === 'new' ? undefined : editing} port={list.port} close={() => setEditing(null)} />}
  </>
}

function actionText(trigger: WebhookTrigger): string {
  return trigger.action.kind === 'task' ? t('WebhookTrigger.action.task') : t('WebhookTrigger.action.conversation')
}

function WebhookTriggerRow({ trigger, edit }: { trigger: WebhookTrigger; edit: () => void }) {
  const { id, name, enabled, last } = trigger
  const [testing, setTesting] = useState(false)

  async function remove() {
    if (await askConfirm({ message: t('WebhookTrigger.confirm', { name }), confirm: t('WebhookTrigger.delete'), danger: true })) {
      await perform((rpc) => rpc.call('webhookTriggers.delete', { id }))
    }
  }
  const result = last && [dayAndTime(last.at), t(`WebhookTrigger.result.${last.reason}`), last.status && `HTTP ${last.status}`]
    .filter(Boolean).join(' · ')
  return <SettingsRow label={`${name} · ${actionText(trigger)}`}
    description={<span aria-live="polite">
      {!enabled && t('WebhookTrigger.off') + ' '}
      {result ?? t('WebhookTrigger.never')}
    </span>}
    control={() => <div className="webhook-actions">
      <button className="button" disabled={testing} onClick={async () => {
        setTesting(true)
        await perform((rpc) => rpc.call('webhookTriggers.test', { id }))
        setTesting(false)
      }}>{testing ? t('WebhookTrigger.testing') : t('WebhookTrigger.test')}</button>
      <button className="button" onClick={edit}>{t('WebhookTrigger.edit')}</button>
      <button className="button ghost" onClick={() => void remove()}>{t('WebhookTrigger.delete')}</button>
    </div>} />
}

function WebhookTriggerDialog({ trigger, port, close }: { trigger?: WebhookTrigger; port: number | null; close: () => void }) {
  useOccludesBrowser()
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const enabledId = useId()
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  const rpc = useCore((s) => s.rpc)
  const [conversations, setConversations] = useState<Conversation[]>([])
  useEffect(() => {
    if (!rpc) return
    void perform((client) => client.call('conversations.list', {})).then((all) => {
      if (all) setConversations(all.filter((each) => !each.taskId && each.archivedAt == null))
    })
  }, [rpc])

  const [name, setName] = useState(trigger?.name ?? '')
  const [enabled, setEnabled] = useState(trigger?.enabled ?? true)
  const [kind, setKind] = useState<'task' | 'conversation'>(trigger?.action.kind ?? 'task')
  const [title, setTitle] = useState(trigger?.action.kind === 'task' ? trigger.action.title : '')
  const [details, setDetails] = useState(trigger?.action.kind === 'task' && trigger.action.details ? trigger.action.details : '')
  const [conversationId, setConversationId] = useState(trigger?.action.kind === 'conversation' ? trigger.action.conversationId : '')
  const [text, setText] = useState(trigger?.action.kind === 'conversation' ? trigger.action.text : '')
  const [secret, setSecret] = useState('')
  const [clear, setClear] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const stored = trigger?.hasSecret === true

  // The address exists once a trigger is enabled and its listener holds a port; a fresh
  // trigger gets one on saving.
  const address = port !== null && trigger ? `http://127.0.0.1:${port}/t/${trigger.id}` : null

  async function save() {
    setBusy(true)
    const action = kind === 'task'
      ? { kind: 'task' as const, title: title.trim(), ...(details.trim() ? { details: details.trim() } : {}) }
      : { kind: 'conversation' as const, conversationId, text: text.trim() }
    const result = await perform((rpc) => rpc.call('webhookTriggers.save', {
      id: trigger?.id, name: name.trim(), enabled, action,
      secret: clear ? null : secret.trim() || undefined
    }), setError)
    if (result) close()
    else setBusy(false)
  }

  return <dialog className="modal webhook-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) close() }}>
    <form className="modal-body" onSubmit={(event) => { event.preventDefault(); if (!busy) void save() }}>
      <header className="modal-header">
        <h2 id={titleId}>{trigger ? t('WebhookTrigger.editTitle') : t('WebhookTrigger.add')}</h2>
        <button type="button" className="icon-button modal-close" aria-label={t('WebhookTrigger.cancel')} disabled={busy} onClick={close}><CloseIcon /></button>
      </header>
      <div className="webhook-fields">
        <label className="modal-field">{t('WebhookTrigger.name')}
          <input className="input" required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        {trigger && <div className="modal-field">{t('WebhookTrigger.url')}
          <div className="webhook-actions">
            <code>{address ?? t('WebhookTrigger.urlOff')}</code>
            {address && <CopyButton text={address} />}
          </div>
        </div>}
        <label className="modal-field">{t('WebhookTrigger.action')}
          <select className="input" value={kind} onChange={(event) => {
            setKind(event.target.value === 'task' ? 'task' : 'conversation'); setError('')
          }}>
            <option value="task">{t('WebhookTrigger.action.task')}</option>
            <option value="conversation">{t('WebhookTrigger.action.conversation')}</option>
          </select>
        </label>
        {kind === 'task' ? <>
          <label className="modal-field">{t('WebhookTrigger.title')}
            <input className="input" required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="modal-field">{t('WebhookTrigger.details')}
            <textarea className="input" rows={4} maxLength={12_000} value={details} onChange={(event) => setDetails(event.target.value)} />
          </label>
        </> : <>
          <label className="modal-field">{t('WebhookTrigger.conversation')}
            <select className="input" required value={conversationId} onChange={(event) => setConversationId(event.target.value)}>
              <option value="" disabled>{conversations.length ? t('WebhookTrigger.conversation') : t('WebhookTrigger.noConversations')}</option>
              {conversations.map((each) => <option key={each.id} value={each.id}>{each.title}</option>)}
            </select>
          </label>
          <label className="modal-field">{t('WebhookTrigger.text')}
            <textarea className="input" rows={4} required maxLength={12_000} value={text} onChange={(event) => setText(event.target.value)} />
          </label>
        </>}
        <span className="modal-label">{t('WebhookTrigger.template')}</span>
        <label className="modal-field">{t('WebhookTrigger.secret')}
          <input className="input" type="password" autoComplete="off" maxLength={512} value={secret} disabled={clear}
            placeholder={stored && !clear ? t('WebhookTrigger.stored') : ''} onChange={(event) => setSecret(event.target.value)} />
        </label>
        {stored && <label><input type="checkbox" checked={clear} onChange={(event) => { setSecret(''); setClear(event.target.checked) }} /> {t('WebhookTrigger.clear')}</label>}
        <div className="webhook-actions">
          <span id={enabledId}>{t('WebhookTrigger.enabled')}</span>
          <Toggle labelId={enabledId} checked={enabled} onChange={setEnabled} />
        </div>
      </div>
      {error && <p className="modal-error" role="alert">{error}</p>}
      <footer className="modal-footer">
        <button type="button" className="button ghost" disabled={busy} onClick={close}>{t('WebhookTrigger.cancel')}</button>
        <button className="button primary" disabled={busy || !name.trim() || (kind === 'task' ? !title.trim() : !conversationId || !text.trim())}>
          {t('WebhookTrigger.save')}
        </button>
      </footer>
    </form>
  </dialog>
}
