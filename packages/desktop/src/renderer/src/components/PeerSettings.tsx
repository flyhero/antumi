import { useEffect, useState } from 'react'
import { PeerTarget, type Peer } from '@antumi/protocol'
import { askConfirm } from '../confirm-dialog'
import { canPickFolder, pickFolder } from '../desktop-bridge'
import { coreOf } from '../hosts'
import { useHostKey } from '../host-scope'
import { loadPeers, setNodeActivityOpen, useCore, usePerform } from '../core-store'
import { t } from '../i18n'
import { agoText } from '../labels'
import { SettingsGroup, SettingsRow } from './SettingsControls'
import { LaptopIcon } from './icons'
import { PeerWorkflowDiagram } from './PeerWorkflowDiagram'
import { PeerTeamTopologyDiagram } from './PeerTeamTopologyDiagram'
import { PeerWorkExchangeDiagram } from './PeerWorkExchangeDiagram'

// 设置 → 跨主机节点 (docs/PRD 跨主机智能体团队, FR-01): the nodes this computer trusts, each paired
// over SSH. A pairing starts here (outbound) or arrives from the other node (inbound); the owner
// confirms or refuses, then the pair stands until one side revokes it.

export function useFederatedSquadsSupported(): boolean {
  return useCore((s) => s.rpc?.features.includes('federated-squads') ?? false)
}

export function PeerSettings() {
  const host = useHostKey()
  const perform = usePerform()
  const rpc = useCore((s) => s.rpc)
  const federated = useFederatedSquadsSupported()
  // The records live in the store, kept current by core's peers.changed; this page only edits.
  const peers = useCore((s) => s.peers) ?? []
  const [adding, setAdding] = useState(false)
  const [connecting, setConnecting] = useState<string | null>(null)

  // The startup listing is asked once per connection and its failure is silent; when this page
  // opens while the store still holds nothing, ask again so a missed read does not read as
  // "no nodes" while the pairing itself stands (the add check looks the record up directly).
  // A change arriving while the read runs wins: it is newer than what the listing answers with.
  useEffect(() => {
    if (!rpc?.features.includes('federated-squads') || coreOf(host).getState().peers !== null) return
    let listed = false
    const off = rpc.on('peers.changed', () => { listed = true })
    loadPeers(host, rpc, () => listed)
    return () => { off() }
  }, [rpc, host])

  const add = async (fields: { name: string; target: string; autoAccept: boolean; callbackTarget?: string; password?: string }) => {
    // The password, typed once, only installs this machine's public key on the far node — it is
    // never stored and never reaches the pairing record. A failed install keeps the form open so
    // the operator can fix the password or drop it and configure key login by hand.
    if (fields.password) {
      const installed = await perform((rpc) => rpc.call('peers.installKey', { destination: fields.target, password: fields.password ?? '' }))
      if (!installed) return
    }
    const added = await perform((rpc) => rpc.call('peers.add', {
      name: fields.name, target: fields.target, autoAccept: fields.autoAccept,
      ...(fields.callbackTarget ? { callbackTarget: fields.callbackTarget } : {})
    }))
    if (added) setAdding(false)
  }

  const connect = async (peer: Peer) => {
    setConnecting(peer.id)
    try {
      await perform((rpc) => rpc.call('peers.connect', { id: peer.id }))
    } finally {
      setConnecting(null)
    }
  }

  const confirm = async (peer: Peer) => {
    // The other node's identity rides in the pairing request; the owner only says yes or no.
    // The record turns paired when core's peers.changed reaches the store.
    await perform((rpc) => rpc.call('peers.confirm', {
      requestId: peer.id,
      nodeId: peer.nodeId ?? '',
      publicKeyFingerprint: peer.publicKeyFingerprint ?? ''
    }))
  }

  const refuse = async (peer: Peer) => {
    const confirmed = await askConfirm({ message: t('PeerSettings.refuseConfirm', { name: peer.name }), confirm: t('PeerSettings.refuse'), danger: true })
    if (confirmed) await perform((rpc) => rpc.call('peers.refuse', { requestId: peer.id }))
  }

  const revoke = async (peer: Peer) => {
    const confirmed = await askConfirm({ message: t('PeerSettings.revokeConfirm', { name: peer.name }), confirm: t('PeerSettings.revoke'), danger: true })
    if (confirmed) await perform((rpc) => rpc.call('peers.remove', { id: peer.id }))
  }

  // A request the far node never answered can be withdrawn: nothing has paired, so removing the
  // record ends it (the far side's own open request finds no counterpart when its owner answers).
  const cancelRequest = async (peer: Peer) => {
    const confirmed = await askConfirm({ message: t('PeerSettings.cancelConfirm', { name: peer.name }), confirm: t('PeerSettings.cancelRequest'), danger: true })
    if (confirmed) await perform((rpc) => rpc.call('peers.remove', { id: peer.id }))
  }

  // A revoked record only keeps the history: pairing the same target again starts a fresh request
  // (FR-01), which the other node's owner confirms once more.
  const readd = async (peer: Peer) => {
    await perform((rpc) => rpc.call('peers.add', {
      name: peer.name, target: peer.target, autoAccept: peer.autoAccept,
      ...(peer.callbackTarget ? { callbackTarget: peer.callbackTarget } : {})
    }))
  }

  const saveBridgePath = async (peer: Peer, path: string | null) => {
    await perform((rpc) => rpc.call('peers.setBridgePath', { id: peer.id, path }))
  }

  const saveCallbackTarget = async (peer: Peer, target: string | null) => {
    await perform((rpc) => rpc.call('peers.setCallbackTarget', { id: peer.id, target }))
  }

  // A record that was paired before and is only offline (it has a node id and a contact time) is
  // still a pairing, not a request awaiting the owner's answer; refusing it would delete the pair.
  const isPairedRecord = (peer: Peer) => peer.status === 'paired' || (peer.status === 'disconnected' && peer.lastContactAt !== null)
  const paired = peers.filter(isPairedRecord)
  const open = peers.filter((peer) => peer.status === 'disconnected' && !isPairedRecord(peer) && peer.direction === 'inbound')
  const outbound = peers.filter((peer) => peer.status === 'disconnected' && !isPairedRecord(peer) && peer.direction === 'outbound')
  const revoked = peers.filter((peer) => peer.status === 'revoked')

  return (
    <>
      <PeerWorkflowDiagram />
      <PeerTeamTopologyDiagram />
      <PeerWorkExchangeDiagram />

      <SettingsGroup title={t('PeerSettings.title')} icon={<LaptopIcon />}>
        <SettingsRow
          label={t('PeerSettings.add')}
          description={t('PeerSettings.addDescription')}
          control={() => (
            <button type="button" className="button" onClick={() => setAdding(true)}>
              {t('PeerSettings.add')}
            </button>
          )}
        />
        {adding && <AddForm onAdd={add} onCancel={() => setAdding(false)} />}
        <SettingsRow
          label={t('PeerSettings.nodeActivity')}
          description={t('PeerSettings.nodeActivityDescription')}
          control={() => (
            <button type="button" className="button" onClick={() => setNodeActivityOpen(true)}>
              {t('PeerSettings.nodeActivity')}
            </button>
          )}
        />
      </SettingsGroup>

      {federated && <DeclaredProjects />}

      {open.length > 0 && (
        <SettingsGroup title={t('PeerSettings.inbound')} icon={<LaptopIcon />}>
          {open.map((peer) => (
            <PeerRow key={peer.id} peer={peer} onConfirm={() => void confirm(peer)} onRefuse={() => void refuse(peer)} />
          ))}
        </SettingsGroup>
      )}

      {outbound.length > 0 && (
        <SettingsGroup title={t('PeerSettings.outbound')} icon={<LaptopIcon />}>
          {outbound.map((peer) => (
            <PeerRow
              key={peer.id}
              peer={peer}
              onConnect={() => void connect(peer)}
              connecting={connecting === peer.id}
              onCancelRequest={() => void cancelRequest(peer)}
              onCallbackTargetSave={(target) => void saveCallbackTarget(peer, target)}
            />
          ))}
        </SettingsGroup>
      )}

      {paired.length > 0 && (
        <SettingsGroup title={t('PeerSettings.paired')} icon={<LaptopIcon />}>
          {paired.map((peer) => (
            <PeerRow
              key={peer.id}
              peer={peer}
              onConnect={peer.status === 'disconnected' ? () => void connect(peer) : undefined}
              connecting={connecting === peer.id}
              onRevoke={() => void revoke(peer)}
              onBridgePathSave={(path) => void saveBridgePath(peer, path)}
              onCallbackTargetSave={(target) => void saveCallbackTarget(peer, target)}
            />
          ))}
        </SettingsGroup>
      )}

      {revoked.length > 0 && (
        <SettingsGroup title={t('PeerSettings.revoked')} icon={<LaptopIcon />}>
          {revoked.map((peer) => (
            <PeerRow
              key={peer.id}
              peer={peer}
              onReadd={() => void readd(peer)}
            />
          ))}
        </SettingsGroup>
      )}

      {peers.length === 0 && !adding && (
        <p className="settings-row-description mobile-empty">{t('PeerSettings.empty')}</p>
      )}
    </>
  )
}

type DeclaredRepoRow = { repoUrl: string; path: string; ready: boolean }
type WorkRootState = { workRoot: string | null; allowedRepoUrls: string[] }

// 方案 A (FR-03/HC-02): the operator authorizes one working root once. A paired node then names a
// Git URL and a relative repo name, and core derives `<root>/<repoDir>`, clones it, and declares
// that path back via `projects.list`. Only paths ever cross the peer channel; the URL stays local
// on this node. Existing explicit folder declarations remain supported.
function DeclaredProjects() {
  const perform = usePerform()
  const host = useHostKey()
  const rpc = useCore((s) => s.rpc)
  const [paths, setPaths] = useState<string[]>([])
  const [repos, setRepos] = useState<DeclaredRepoRow[]>([])
  const [root, setRoot] = useState<WorkRootState>({ workRoot: null, allowedRepoUrls: [] })
  const [supported, setSupported] = useState(false)
  const [editingRoot, setEditingRoot] = useState(false)
  const [rootInput, setRootInput] = useState('')
  const [addingUrl, setAddingUrl] = useState(false)
  const [urlInput, setUrlInput] = useState('')
  const [saving, setSaving] = useState(false)

  const reload = async () => {
    const result = await perform(async (rpc) => ({
      paths: await rpc.call('peers.declaredProjects', {}),
      repos: await rpc.call('peers.declaredRepos', {}),
      root: await rpc.call('peers.workRoot', {})
    }), () => {})
    if (result) { setPaths(result.paths); setRepos(result.repos); setRoot(result.root); setSupported(true) }
  }
  useEffect(() => { void reload() }, [rpc])
  if (!supported) return null

  const saveRoot = async (value: string | null) => {
    setSaving(true)
    try {
      const next = await perform<WorkRootState>((rpc) => rpc.call('peers.setWorkRoot', { workRoot: value, allowedRepoUrls: root.allowedRepoUrls }))
      if (next) setRoot(next)
      setEditingRoot(false)
    } finally {
      setSaving(false)
      void reload()
    }
  }
  const saveAllowedUrl = async () => {
    setSaving(true)
    try {
      const next = await perform<WorkRootState>((rpc) => rpc.call('peers.setWorkRoot', {
        workRoot: root.workRoot, allowedRepoUrls: [...root.allowedRepoUrls, urlInput.trim()]
      }))
      if (next) setRoot(next)
      setAddingUrl(false); setUrlInput('')
    } finally {
      setSaving(false)
      void reload()
    }
  }
  const removeAllowedUrl = async (url: string) => {
    const next = await perform<WorkRootState>((rpc) => rpc.call('peers.setWorkRoot', {
      workRoot: root.workRoot, allowedRepoUrls: root.allowedRepoUrls.filter((item) => item !== url)
    }))
    if (next) setRoot(next)
  }
  const plainPaths = paths.filter((item) => !repos.some((repo) => repo.path === item))
  const add = async () => {
    const folder = await pickFolder(host, undefined, t('PeerSettings.declaredProjectsPickTitle'))
    if (!folder) return
    const next = await perform<string[]>((rpc) => rpc.call('peers.setDeclaredProjects', { paths: [...plainPaths, folder] }))
    if (next) { setPaths(next); void reload() }
  }
  const removePath = async (path: string) => {
    const next = await perform<string[]>((rpc) => rpc.call('peers.setDeclaredProjects', { paths: plainPaths.filter((item) => item !== path) }))
    if (next) setPaths(next)
  }
  const prepareRepo = async (path: string) => {
    await perform((rpc) => rpc.call('peers.prepareDeclaredRepo', { path }))
    void reload()
  }
  const removeRepo = async (path: string) => {
    await perform((rpc) => rpc.call('peers.removeDeclaredRepo', { path }))
    void reload()
  }

  return (
    <SettingsGroup title={t('PeerSettings.declaredProjectsTitle')} icon={<LaptopIcon />}>
      <SettingsRow
        label={t('PeerSettings.workRootLabel')}
        description={t('PeerSettings.workRootDescription')}
        control={() => (
          <div className="mobile-inline-form">
            {root.workRoot && <span className="muted">{root.workRoot}</span>}
            <button type="button" className="button" onClick={() => { setRootInput(root.workRoot ?? ''); setEditingRoot(true) }}>
              {t(root.workRoot ? 'PeerSettings.workRootEdit' : 'PeerSettings.workRootSet')}
            </button>
            {root.workRoot && <button type="button" className="link-button" onClick={() => void saveRoot(null)}>{t('PeerSettings.workRootClear')}</button>}
          </div>
        )}
      />
      {editingRoot && (
        <form className="mobile-relay-step" onSubmit={(event) => { event.preventDefault(); void saveRoot(rootInput.trim() || null) }}>
          <p className="settings-row-description">{t('PeerSettings.workRootFormDescription')}</p>
          <div className="mobile-inline-form">
            <input
              className="input"
              placeholder={t('PeerSettings.workRootPlaceholder')}
              value={rootInput}
              maxLength={2000}
              onChange={(event) => setRootInput(event.target.value)}
              aria-label={t('PeerSettings.workRootLabel')}
              style={{ flex: 1, minWidth: 0 }}
            />
            {canPickFolder() && (
              <button type="button" className="button ghost" onClick={async () => {
                const folder = await pickFolder(host, rootInput.trim() || undefined, t('PeerSettings.workRootPickTitle'))
                if (folder) setRootInput(folder)
              }}>{t('PeerSettings.declaredRepoBrowse')}</button>
            )}
            <button type="submit" className="button primary" disabled={saving || !rootInput.trim()}>{t('PeerSettings.save')}</button>
            <button type="button" className="button ghost" onClick={() => setEditingRoot(false)}>{t('PeerSettings.cancel')}</button>
          </div>
        </form>
      )}
      {root.workRoot && (
        <>
          <SettingsRow
            label={t('PeerSettings.allowedUrlsLabel')}
            description={t('PeerSettings.allowedUrlsDescription')}
            control={() => (
              <button type="button" className="button" onClick={() => setAddingUrl(true)}>{t('PeerSettings.allowedUrlsAdd')}</button>
            )}
          />
          {addingUrl && (
            <form className="mobile-relay-step" onSubmit={(event) => { event.preventDefault(); void saveAllowedUrl() }}>
              <div className="mobile-inline-form">
                <input
                  className="input"
                  placeholder={t('PeerSettings.declaredRepoUrlPlaceholder')}
                  value={urlInput}
                  maxLength={2000}
                  onChange={(event) => setUrlInput(event.target.value)}
                  aria-label={t('PeerSettings.allowedUrlsLabel')}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button type="submit" className="button primary" disabled={saving || !urlInput.trim()}>{t('PeerSettings.save')}</button>
                <button type="button" className="button ghost" onClick={() => setAddingUrl(false)}>{t('PeerSettings.cancel')}</button>
              </div>
            </form>
          )}
          {root.allowedRepoUrls.map((url) => (
            <SettingsRow
              key={url}
              label={url}
              control={() => (
                <button type="button" className="link-button" onClick={() => void removeAllowedUrl(url)}>{t('PeerSettings.declaredProjectsRemove')}</button>
              )}
            />
          ))}
        </>
      )}
      <SettingsRow
        label={t('PeerSettings.declaredProjectsLabel')}
        description={t('PeerSettings.declaredProjectsDescription')}
        control={() => (
          <button type="button" className="button" disabled={!canPickFolder()} onClick={() => void add()}>
            {t('PeerSettings.declaredProjectsAdd')}
          </button>
        )}
      />
      {repos.map((item) => (
        <SettingsRow
          key={item.path}
          label={item.repoUrl}
          description={`${item.path} · ${t(item.ready ? 'PeerSettings.declaredRepoReady' : 'PeerSettings.declaredRepoNotReady')}`}
          control={() => (
            <div className="mobile-inline-form">
              {!item.ready && <button type="button" className="link-button" onClick={() => void prepareRepo(item.path)}>{t('PeerSettings.declaredRepoRetry')}</button>}
              <button type="button" className="link-button" onClick={() => void removeRepo(item.path)}>{t('PeerSettings.declaredProjectsRemove')}</button>
            </div>
          )}
        />
      ))}
      {plainPaths.map((item) => (
        <SettingsRow
          key={item}
          label={item}
          control={() => (
            <button type="button" className="link-button" onClick={() => void removePath(item)}>
              {t('PeerSettings.declaredProjectsRemove')}
            </button>
          )}
        />
      ))}
    </SettingsGroup>
  )
}

function AddForm({ onAdd, onCancel }: { onAdd: (fields: { name: string; target: string; autoAccept: boolean; callbackTarget?: string; password?: string }) => void; onCancel: () => void }) {
  const [name, setName] = useState('')
  const [target, setTarget] = useState('')
  const [callbackTarget, setCallbackTarget] = useState('')
  const [password, setPassword] = useState('')
  const [autoAccept, setAutoAccept] = useState(false)
  const targetValid = PeerTarget.safeParse(target.trim()).success
  const callbackValid = callbackTarget.trim().length === 0 || PeerTarget.safeParse(callbackTarget.trim()).success
  const nameValid = name.trim().length > 0 && name.trim().length <= 80

  return (
    <form className="mobile-relay-step" onSubmit={(event) => {
      event.preventDefault()
      if (!nameValid || !targetValid || !callbackValid) return
      onAdd({
        name: name.trim(), target: target.trim(), autoAccept,
        ...(callbackTarget.trim() ? { callbackTarget: callbackTarget.trim() } : {}),
        ...(password ? { password } : {})
      })
    }}>
      <p className="settings-row-label">{t('PeerSettings.addForm')}</p>
      <p className="settings-row-description">{t('PeerSettings.addFormDescription')}</p>
      <div className="mobile-inline-form">
        <input
          className="input"
          placeholder={t('PeerSettings.namePlaceholder')}
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-label={t('PeerSettings.name')}
        />
        <input
          className="input"
          placeholder={t('PeerSettings.targetPlaceholder')}
          value={target}
          onChange={(event) => setTarget(event.target.value)}
          aria-label={t('PeerSettings.target')}
        />
        <input
          className="input"
          type="password"
          autoComplete="new-password"
          placeholder={t('PeerSettings.sshPasswordPlaceholder')}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          aria-label={t('PeerSettings.sshPassword')}
        />
        <button type="submit" className="button primary" disabled={!nameValid || !targetValid || !callbackValid}>{t('PeerSettings.add')}</button>
        <button type="button" className="button ghost" onClick={onCancel}>{t('PeerSettings.cancel')}</button>
      </div>
      <div className="mobile-inline-form" style={{ marginTop: 4 }}>
        <input
          className="input"
          placeholder={t('PeerSettings.callbackTargetPlaceholder')}
          value={callbackTarget}
          onChange={(event) => setCallbackTarget(event.target.value)}
          aria-label={t('PeerSettings.callbackTarget')}
          style={{ flex: 1, minWidth: 0 }}
        />
      </div>
      <p className="settings-row-description" style={{ marginTop: 2 }}>{t('PeerSettings.callbackTargetDescription')}</p>
      <p className="settings-row-description" style={{ marginTop: 2 }}>{t('PeerSettings.sshPasswordHint')}</p>
      <div className="mobile-pairing-actions">
        <label className="mobile-device-name">
          <input
            type="checkbox"
            checked={autoAccept}
            onChange={(event) => setAutoAccept(event.target.checked)}
          />
          <span>{t('PeerSettings.autoAccept')}</span>
        </label>
      </div>
      {target.trim() && !targetValid && (
        <p className="settings-row-description mobile-field-error" role="alert">{t('PeerSettings.targetInvalid')}</p>
      )}
      {callbackTarget.trim() && !callbackValid && (
        <p className="settings-row-description mobile-field-error" role="alert">{t('PeerSettings.callbackTargetInvalid')}</p>
      )}
    </form>
  )
}

function PeerRow({ peer, onConfirm, onRefuse, onConnect, connecting, onRevoke, onCancelRequest, onReadd, onBridgePathSave, onCallbackTargetSave }: {
  peer: Peer
  onConfirm?: () => void
  onRefuse?: () => void
  onConnect?: () => void
  connecting?: boolean
  onRevoke?: () => void
  onCancelRequest?: () => void
  onReadd?: () => void
  onBridgePathSave?: (path: string | null) => void
  onCallbackTargetSave?: (target: string | null) => void
}) {
  const statusText = peer.status === 'paired'
    ? t('PeerSettings.statusPaired')
    : peer.status === 'disconnected'
      ? peer.lastContactAt !== null
        ? t('PeerSettings.statusOffline')
        : peer.direction === 'inbound' ? t('PeerSettings.statusInbound') : t('PeerSettings.statusOutbound')
      : t('PeerSettings.statusRevoked')

  const seen = peer.lastContactAt ? t('PeerSettings.lastContact', { ago: agoText(peer.lastContactAt) }) : t('PeerSettings.neverContacted')

  return (
    <SettingsRow
      label={peer.name}
      description={`${peer.target} · ${statusText} · ${seen}`}
      control={() => (
        <>
          <div className="mobile-device-controls">
            {onConnect && (
              <button type="button" className="button primary" disabled={connecting} onClick={onConnect}>
                {connecting ? t('PeerSettings.connecting') : t('PeerSettings.connect')}
              </button>
            )}
            {onConfirm && (
              <button type="button" className="button primary" onClick={onConfirm}>{t('PeerSettings.confirm')}</button>
            )}
            {onRefuse && (
              <button type="button" className="button ghost" onClick={onRefuse}>{t('PeerSettings.refuse')}</button>
            )}
            {onRevoke && (
              <button type="button" className="button small" onClick={onRevoke}>{t('PeerSettings.revoke')}</button>
            )}
            {onCancelRequest && (
              <button type="button" className="button small" onClick={onCancelRequest}>{t('PeerSettings.cancelRequest')}</button>
            )}
            {onReadd && (
              <button type="button" className="button small" onClick={onReadd}>{t('PeerSettings.readd')}</button>
            )}
          </div>
          {onCallbackTargetSave && (
            <PeerFieldInput
              value={peer.callbackTarget ?? ''}
              placeholder={t('PeerSettings.callbackTargetPlaceholder')}
              label={t('PeerSettings.callbackTarget')}
              hint={t('PeerSettings.callbackTargetDescription')}
              invalid={trimmedInvalid(peer.callbackTarget ?? '')}
              onSave={onCallbackTargetSave}
            />
          )}
          {peer.status === 'paired' && onBridgePathSave && (
            <PeerFieldInput
              value={peer.bridgePath ?? ''}
              placeholder={t('PeerSettings.bridgePathPlaceholder')}
              label={t('PeerSettings.bridgePath')}
              hint={t('PeerSettings.bridgePathHint')}
              onSave={onBridgePathSave}
            />
          )}
        </>
      )}
    />
  )
}

// Whether a drafted field text is a bad value the save must refuse: empty means clearing, which
// every editable field allows.
function trimmedInvalid(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.length > 0 && !PeerTarget.safeParse(trimmed).success
}

// One editable record field as a row under the peer: an input, a save button armed only when the
// draft differs from the record, and the hint that explains what the field is for. Empty saves as
// null, clearing the field; a bad target keeps the button off until the draft is legal again.
function PeerFieldInput({ value, placeholder, label, hint, onSave, invalid = false }: {
  value: string
  placeholder: string
  label: string
  hint: string
  onSave: (next: string | null) => void
  invalid?: boolean
}) {
  const [text, setText] = useState(value)
  const trimmed = text.trim()
  const dirty = trimmed !== value
  return (
    <div style={{ marginTop: 4 }}>
      <div className="mobile-inline-form">
        <input
          className="input"
          placeholder={placeholder}
          value={text}
          onChange={(event) => setText(event.target.value)}
          aria-label={label}
          style={{ flex: 1, minWidth: 0 }}
        />
        <button
          type="button"
          className="button small"
          disabled={!dirty || invalid}
          onClick={() => { onSave(trimmed.length > 0 ? trimmed : null); setText(trimmed) }}
        >
          {t('PeerSettings.save')}
        </button>
      </div>
      <p className="settings-row-description" style={{ marginTop: 2 }}>{hint}</p>
      {invalid && <p className="settings-row-description mobile-field-error" role="alert">{t('PeerSettings.callbackTargetInvalid')}</p>}
    </div>
  )
}