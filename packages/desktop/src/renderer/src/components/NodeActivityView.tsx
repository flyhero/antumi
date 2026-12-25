import { useEffect, useState } from 'react'
import { MAX_REMOTE_WORK_RETRIES, PEER_AUDIT_KINDS, PEER_RATE_LIMIT, remoteWorkOpen, type Peer, type PeerAuditEvent, type PeerAuditKind, type RemoteWaitMode, type RemoteWork, type RemoteWorkSettings, type RemoteWorkWait } from '@antumi/protocol'
import { localized, t } from '../i18n'
import { askConfirm } from '../confirm-dialog'
import { coreOf } from '../hosts'
import { useHostKey } from '../host-scope'
import { refreshNodeActivityAudit, refreshNodeActivityWorks, setNodeActivityKindFilter, setNodeActivityPeerFilter, useCore, usePerform } from '../core-store'
import { agoText } from '../labels'
import { workHeadline } from '../squad-progress'
import { ChatMarkdown } from './ChatMarkdown'
import { LaptopIcon } from './icons'

// The node-activity page (docs/PRD 跨主机智能体团队, FR-06/FR-10/FR-11): what this node ran for
// other nodes and what settled, the results that came back read-only, and the trail of what
// crossed — filterable by node and by kind, with the connection's own alarms (a limit reached, a
// node identity mismatch) marked.
const REMOTE_STATE: Record<RemoteWork['state'], string> = localized(() => ({
  queued: t('NodeActivity.stateQueued'), running: t('NodeActivity.stateRunning'), awaiting: t('NodeActivity.stateAwaiting'),
  completed: t('NodeActivity.stateCompleted'), failed: t('NodeActivity.stateFailed'), cancelled: t('NodeActivity.stateCancelled'),
  delivered: t('NodeActivity.stateDelivered'), unreachable: t('NodeActivity.stateUnreachable'), autoConfirmed: t('NodeActivity.stateAutoConfirmed')
}))
const AUDIT_KIND: Record<PeerAuditKind, string> = localized(() => ({
  peer_pair_created: t('NodeActivity.kindPairCreated'), peer_pair_removed: t('NodeActivity.kindPairRemoved'), peer_pair_refused: t('NodeActivity.kindPairRefused'),
  remote_work_dispatched: t('NodeActivity.kindDispatched'), remote_work_accepted: t('NodeActivity.kindAccepted'), remote_work_refused: t('NodeActivity.kindRefused'),
  remote_work_failed: t('NodeActivity.kindFailed'), remote_config_edit: t('NodeActivity.kindConfigEdit'), remote_config_synced: t('NodeActivity.kindConfigSynced'), synced_team_removed: t('NodeActivity.kindSyncedTeamRemoved'),
  config_conflict: t('NodeActivity.kindConfigConflict'), permission_widened: t('NodeActivity.kindPermissionWidened'),
  question_forwarded: t('NodeActivity.kindQuestionForwarded'), question_answered: t('NodeActivity.kindQuestionAnswered'), approval_handled: t('NodeActivity.kindApprovalHandled'), auto_confirmed: t('NodeActivity.kindAutoConfirmed'),
  remote_unreachable: t('NodeActivity.kindRemoteUnreachable'), remote_reconnected: t('NodeActivity.kindRemoteReconnected'),
  branch_fetch_failed: t('NodeActivity.kindBranchFetchFailed'), rate_limited: t('NodeActivity.kindRateLimited'),
  node_id_mismatch: t('NodeActivity.kindNodeIdMismatch'), replay_refused: t('NodeActivity.kindReplayRefused')
}))
// The trail's alarms (FR-10): a limit reached and a node identity mismatch are the connection's
// own security events, marked where the trail lists them.
const AUDIT_ALERTS: ReadonlySet<PeerAuditKind> = new Set(['rate_limited', 'node_id_mismatch', 'replay_refused'])

export function NodeActivityView() {
  const host = useHostKey()
  const perform = usePerform()
  const rpc = useCore((s) => s.rpc)
  const works = useCore((s) => s.nodeActivityWorks)
  const audit = useCore((s) => s.nodeActivityAudit)
  const peerFilter = useCore((s) => s.nodeActivityPeerId)
  const kindFilter = useCore((s) => s.nodeActivityKind)
  const [teamFilter, setTeamFilter] = useState<string | null>(null)
  const [peers, setPeers] = useState<Peer[]>([])
  const [squadNames, setSquadNames] = useState<Record<string, string>>({})
  const [memberNames, setMemberNames] = useState<Record<string, string>>({})
  const [waits, setWaits] = useState<RemoteWorkWait[]>([])
  const [settings, setSettings] = useState<RemoteWorkSettings | null>(null)
  const loadWaits = () => {
    void perform<RemoteWorkWait[]>((rpc) => rpc.call('remoteWaits.list', {})).then((next) => { if (next) setWaits(next) })
  }
  // A page action (stop, refuse, answer) re-reads both the waits and the works, so a row never goes
  // stale if a live change event was missed during a reconnect (FR-11).
  const refresh = () => {
    loadWaits()
    refreshNodeActivityWorks(perform, host)
  }
  // What arrived while the page was closed was not kept: reload both lists on open (FR-11).
  useEffect(() => {
    refreshNodeActivityWorks(perform, host)
    refreshNodeActivityAudit(perform, host)
  }, [host])
  useEffect(() => {
    if (!rpc) return
    let live = true
    void perform<Peer[]>((rpc) => rpc.call('peers.list', {})).then((next) => { if (live && next) setPeers(next) })
    // A work's squadRunId is a run id, not a squad id: read the run snapshot for its team name and
    // member names (FR-11). Historical runs are no longer in activeRuns, so read every squad's runs
    // too — otherwise a settled result card falls back to "unknown team".
    type RunSnapshot = { id: string; squad: { name: string; members: { id: string; name: string }[] } }
    const indexRuns = (runs: RunSnapshot[]) => {
      setSquadNames((current) => ({ ...Object.fromEntries(runs.map((run) => [run.id, run.squad.name])), ...current }))
      setMemberNames((current) => ({ ...Object.fromEntries(runs.flatMap((run) => run.squad.members.map((member) => [member.id, member.name]))), ...current }))
    }
    void perform<RunSnapshot[]>((rpc) => rpc.call('squads.activeRuns', {})).then((runs) => {
      if (!live || !runs) return
      indexRuns(runs)
    })
    void perform<{ id: string }[]>((rpc) => rpc.call('squads.list', {})).then(async (list) => {
      if (!live || !list) return
      const runs = (await Promise.all(list.map((squad) =>
        perform<RunSnapshot[]>((rpc) => rpc.call('squads.runs', { id: squad.id })).then((result) => result ?? [])
      ))).flat()
      if (live) indexRuns(runs)
    })
    void perform<RemoteWorkSettings>((rpc) => rpc.call('remoteSettings.get', {})).then((next) => { if (live && next) setSettings(next) })
    loadWaits()
    const off = rpc.on('remoteWaits.changed', () => loadWaits())
    return () => { live = false; off() }
  }, [rpc])
  const peerName = (id: string | null) => peers.find((peer) => peer.id === id)?.name ?? t('NodeActivity.unknownPeer')
  // FR-10: filter works and their audit trail by node and by team run.
  const teamRuns = [...new Set([
    ...works.map((work) => work.squadRunId),
    ...audit.map((event) => typeof event.data.squadRunId === 'string' ? event.data.squadRunId : null).filter((id): id is string => id !== null)
  ])]
  const workTeam = (workId: unknown) => typeof workId === 'string' ? works.find((work) => work.id === workId)?.squadRunId : undefined
  const shownWorks = works.filter((work) => (!peerFilter || work.peerId === peerFilter) && (!teamFilter || work.squadRunId === teamFilter))
  const shownAudit = audit.filter((event) => {
    if (peerFilter && event.peerId !== peerFilter) return false
    if (kindFilter && event.kind !== kindFilter) return false
    if (!teamFilter) return true
    const runId = typeof event.data.squadRunId === 'string' ? event.data.squadRunId : workTeam(event.data.workId)
    return runId === teamFilter
  })
  const shownWaits = waits.filter((wait) => {
    const work = works.find((entry) => entry.id === wait.workId)
    return (!peerFilter || work?.peerId === peerFilter) && (!teamFilter || work?.squadRunId === teamFilter)
  })
  const exportAudit = () => {
    void perform<PeerAuditEvent[]>((rpc) => rpc.call('peers.auditExport', {})).then((rows) => {
      if (!rows) return
      const url = URL.createObjectURL(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `antumi-node-audit-${new Date().toISOString().slice(0, 10)}.json`
      link.click()
      URL.revokeObjectURL(url)
    })
  }
  // FR-11: after trust is revoked, this node no longer shows the other node's result cards.
  const trustedPeers = new Set(peers.filter((peer) => peer.status !== 'revoked').map((peer) => peer.id))
  const settled = shownWorks.filter((work) => !remoteWorkOpen(work) && work.result !== null && (peers.length === 0 || trustedPeers.has(work.peerId)))
  const running = shownWorks.filter((work) => remoteWorkOpen(work))
  return (
    <section className="worktrees-page node-activity-page" aria-label={t('NodeActivityView.title')}>
      <header className="worktrees-header">
        <div className="worktrees-heading">
          <h2>{t('NodeActivityView.title')}</h2>
          <p className="muted">{t('NodeActivityView.subtitle')}</p>
        </div>
        <div className="mobile-inline-form">
          <select className="input" value={peerFilter ?? ''} aria-label={t('NodeActivityView.peerFilter')} onChange={(event) => setNodeActivityPeerFilter(host, event.target.value || null)}>
            <option value="">{t('NodeActivityView.allPeers')}</option>
            {peers.map((peer) => <option key={peer.id} value={peer.id}>{peer.name}</option>)}
          </select>
          <select className="input" value={kindFilter ?? ''} aria-label={t('NodeActivityView.kindFilter')} onChange={(event) => setNodeActivityKindFilter(host, event.target.value || null)}>
            <option value="">{t('NodeActivityView.allKinds')}</option>
            {PEER_AUDIT_KINDS.map((kind) => <option key={kind} value={kind}>{AUDIT_KIND[kind]}</option>)}
          </select>
          <select className="input" value={teamFilter ?? ''} aria-label={t('NodeActivityView.teamFilter')} onChange={(event) => setTeamFilter(event.target.value || null)}>
            <option value="">{t('NodeActivityView.allTeams')}</option>
            {teamRuns.map((runId) => <option key={runId} value={runId}>{squadNames[runId] ?? runId.slice(0, 8)}</option>)}
          </select>
          <button type="button" className="button ghost" onClick={exportAudit}>{t('NodeActivityView.exportAudit')}</button>
        </div>
      </header>
      <WaitSection waits={shownWaits} works={shownWorks} peerName={peerName} onRefresh={refresh} />
      <WorkSection works={shownWorks} running={running} settled={settled} peerName={peerName} squadNames={squadNames} memberNames={memberNames} onRefresh={refresh} />
      {settings && <SettingsSection settings={settings} onChange={setSettings} />}
      <AuditSection events={shownAudit} peerName={peerName} />
    </section>
  )
}

// The approvals and questions this node owns (FR-04): the executor's human answers or forwards
// questions to the initiator; the initiator only answers forwarded questions and never approves.
function WaitSection({ waits, works, peerName, onRefresh }: {
  waits: readonly RemoteWorkWait[]
  works: readonly RemoteWork[]
  peerName(id: string | null): string
  onRefresh(): void
}) {
  const open = waits.filter((wait) => wait.state === 'waiting')
  return (
    <>
      <h3 className="node-activity-heading">{t('NodeActivityView.waits')}</h3>
      {open.length === 0 && <p className="worktrees-empty muted">{t('NodeActivityView.noWaits')}</p>}
      <ul className="squad-remote-works">
        {open.map((wait) => {
          const work = works.find((entry) => entry.id === wait.workId)
          return <WaitCard key={wait.id} wait={wait} work={work ?? null} peerName={peerName(work?.peerId ?? null)} onRefresh={onRefresh} />
        })}
      </ul>
    </>
  )
}

function WaitCard({ wait, work, peerName, onRefresh }: {
  wait: RemoteWorkWait
  work: RemoteWork | null
  peerName: string
  onRefresh(): void
}) {
  const perform = usePerform()
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const forwarded = wait.side === 'initiator'
  useEffect(() => {
    if (!forwarded && wait.seenAt == null) {
      void perform((rpc) => rpc.call('remoteWaits.seen', { workId: wait.workId })).catch(() => {})
    }
  }, [forwarded, wait.seenAt, wait.workId])
  const act = async (run: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await run()
      setAnswer('')
      onRefresh()
    } finally { setBusy(false) }
  }
  const isApproval = wait.kind === 'approval'
  return (
    <li className="squad-remote-work" data-state="awaiting">
      <div className="squad-work-row">
        <span className="squad-work-text">
          <span className="muted">{peerName} · {isApproval ? t('NodeActivityView.waitApproval') : t('NodeActivityView.waitQuestion')}</span>
          {work ? workHeadline(work.instruction) : wait.title}
          {work && wait.title && <p>{wait.title}</p>}
          {wait.detail && <p className="muted">{wait.detail}</p>}
          {forwarded && <p className="muted">{t('NodeActivityView.waitForwardedHint')}</p>}
        </span>
        <span className="squad-work-actions">
          {forwarded ? (
            <>
              <input className="input" value={answer} maxLength={4000} placeholder={t('NodeActivityView.waitAnswerPlaceholder')} onChange={(event) => setAnswer(event.target.value)} />
              <button type="button" className="button" disabled={busy || !answer.trim()} onClick={() => void act(() => perform((rpc) => rpc.call('remoteWaits.answer', { workId: wait.workId, text: answer.trim() })))}>{t('NodeActivityView.waitAnswer')}</button>
            </>
          ) : isApproval ? (
            <>
              <button type="button" className="button" disabled={busy} onClick={() => void act(() => perform((rpc) => rpc.call('remoteWaits.handle', { workId: wait.workId, decision: 'allow' })))}>{t('NodeActivityView.waitApprove')}</button>
              <button type="button" className="button ghost" disabled={busy} onClick={() => void act(() => perform((rpc) => rpc.call('remoteWaits.handle', { workId: wait.workId, decision: 'deny' })))}>{t('NodeActivityView.waitDeny')}</button>
            </>
          ) : (
            <>
              <input className="input" value={answer} maxLength={4000} placeholder={t('NodeActivityView.waitAnswerPlaceholder')} onChange={(event) => setAnswer(event.target.value)} />
              <button type="button" className="button" disabled={busy || !answer.trim()} onClick={() => void act(() => perform((rpc) => rpc.call('remoteWaits.handle', { workId: wait.workId, message: answer.trim() })))}>{t('NodeActivityView.waitAnswer')}</button>
              <button type="button" className="button ghost" disabled={busy} onClick={() => void act(() => perform((rpc) => rpc.call('remoteWaits.forward', { workId: wait.workId })))}>{t('NodeActivityView.waitForward')}</button>
            </>
          )}
        </span>
      </div>
    </li>
  )
}

// The node's wait mode and timeouts (D8②/FR-06), saved in its own database.
function SettingsSection({ settings, onChange }: { settings: RemoteWorkSettings; onChange(next: RemoteWorkSettings): void }) {
  const perform = usePerform()
  const [draft, setDraft] = useState(settings)
  useEffect(() => setDraft(settings), [settings])
  const save = () => {
    // Clamp to the range the inputs offer (and core accepts), so an out-of-range typed value saves as
    // the nearest valid one instead of being refused silently.
    const clamp = (value: number, min: number, max: number) => {
      const rounded = Number.isFinite(value) ? Math.round(value) : min
      return Math.min(max, Math.max(min, rounded))
    }
    const next: RemoteWorkSettings = {
      waitMode: draft.waitMode,
      approvalWaitTimeoutMs: clamp(draft.approvalWaitTimeoutMs / 60_000, 1, 10080) * 60_000,
      queueTimeoutMs: clamp(draft.queueTimeoutMs / 60_000, 1, 1440) * 60_000,
      unreachableToleranceMs: clamp(draft.unreachableToleranceMs / 3_600_000, 1, 720) * 3_600_000,
      peerRateLimit: clamp(draft.peerRateLimit ?? PEER_RATE_LIMIT, 1, 10_000)
    }
    setDraft(next)
    void perform<RemoteWorkSettings>((rpc) => rpc.call('remoteSettings.save', next))
      .then((saved) => { if (saved) onChange(saved) }).catch(() => { /* keep the clamped draft */ })
  }
  return (
    <section className="node-activity-settings">
      <h3 className="node-activity-heading">{t('NodeActivityView.settingsTitle')}</h3>
      <div className="mobile-inline-form">
        <label className="modal-field">{t('NodeActivityView.waitMode')}
          <select className="input" value={draft.waitMode} onChange={(event) => setDraft({ ...draft, waitMode: event.target.value as RemoteWaitMode })}>
            <option value="wait">{t('NodeActivityView.waitMode.wait')}</option>
            <option value="autoConfirm">{t('NodeActivityView.waitMode.autoConfirm')}</option>
          </select>
        </label>
        <label className="modal-field">{t('NodeActivityView.approvalTimeout')}
          <input className="input" type="number" min={1} max={10080} value={Math.round(draft.approvalWaitTimeoutMs / 60_000)} onChange={(event) => setDraft({ ...draft, approvalWaitTimeoutMs: Number(event.target.value) * 60_000 })} />
        </label>
        <label className="modal-field">{t('NodeActivityView.queueTimeout')}
          <input className="input" type="number" min={1} max={1440} value={Math.round(draft.queueTimeoutMs / 60_000)} onChange={(event) => setDraft({ ...draft, queueTimeoutMs: Number(event.target.value) * 60_000 })} />
        </label>
        <label className="modal-field">{t('NodeActivityView.unreachableTolerance')}
          <input className="input" type="number" min={1} max={720} value={Math.round(draft.unreachableToleranceMs / 3_600_000)} onChange={(event) => setDraft({ ...draft, unreachableToleranceMs: Number(event.target.value) * 3_600_000 })} />
        </label>
        <label className="modal-field">{t('NodeActivityView.peerRateLimit')}
          <input className="input" type="number" min={1} max={10000} value={draft.peerRateLimit ?? PEER_RATE_LIMIT} onChange={(event) => setDraft({ ...draft, peerRateLimit: Number(event.target.value) })} />
        </label>
        <button type="button" className="button" onClick={save}>{t('NodeActivityView.saveSettings')}</button>
      </div>
    </section>
  )
}

// What this node ran for another node (FR-06): open works carry the executor's hand — refuse this
// dispatch or stop this node's session; settled ones show what git says of where they ended.
function WorkSection({ works, running, settled, peerName, squadNames, memberNames, onRefresh }: {
  works: readonly RemoteWork[]
  running: readonly RemoteWork[]
  settled: readonly RemoteWork[]
  peerName(id: string | null): string
  squadNames: Record<string, string>
  memberNames: Record<string, string>
  onRefresh(): void
}) {
  return (
    <>
      <h3 className="node-activity-heading">{t('NodeActivityView.work')}</h3>
      {running.length === 0 && settled.length === 0 && <p className="worktrees-empty muted">{t('NodeActivityView.noWorks')}</p>}
      <ul className="squad-remote-works">
        {running.map((work) => <WorkRow key={work.id} work={work} peerName={peerName(work.peerId)} onRefresh={onRefresh} />)}
      </ul>
      {settled.length > 0 && (
        <>
          <h3 className="node-activity-heading">{t('NodeActivityView.results')}</h3>
          <ul className="squad-remote-works">
            {settled.map((work) => <ResultCard key={work.id} work={work} peerName={peerName(work.peerId)} squadNames={squadNames} memberNames={memberNames} />)}
          </ul>
        </>
      )}
    </>
  )
}

function WorkRow({ work, peerName, onRefresh }: { work: RemoteWork; peerName: string; onRefresh(): void }) {
  const perform = usePerform()
  const open = remoteWorkOpen(work)
  const exhausted = work.attempts >= MAX_REMOTE_WORK_RETRIES + 1
  const refuse = async (reason: 'refused' | 'cancelled', message: string, confirm: string) => {
    if (!await askConfirm({ message, confirm, danger: true })) return
    await perform((rpc) => rpc.call('remoteWorks.refuse', { id: work.id, reason }))
    onRefresh()
  }
  const stopWaiting = async () => {
    if (!await askConfirm({ message: t('NodeActivityView.stopWaitingConfirm'), confirm: t('NodeActivityView.stopWaiting'), danger: true })) return
    await perform((rpc) => rpc.call('remoteWorks.stopWaiting', { id: work.id }))
    onRefresh()
  }
  return (
    <li className="squad-remote-work" data-state={work.state}>
      <div className="squad-work-row">
        <span className="squad-work-text">
          <span className="muted">{peerName}</span>
          {workHeadline(work.instruction)}
          {work.state === 'awaiting' && <p className="muted">{t('NodeActivityView.waitAwaitingHint')}</p>}
        </span>
        <span className="squad-work-status">
          <span className="squad-state" data-state={open ? 'running' : 'done'}>{REMOTE_STATE[work.state]}</span>
          <span className="squad-clock">{t('NodeActivity.attempts', { value1: work.attempts, value2: MAX_REMOTE_WORK_RETRIES + 1 })}</span>
          {exhausted && <span className="muted">{t('NodeActivity.retryExhausted')}</span>}
        </span>
        {work.state === 'unreachable' ? (
          <span className="squad-work-actions">
            <button type="button" className="button ghost" onClick={() => void stopWaiting()}>{t('NodeActivityView.stopWaiting')}</button>
          </span>
        ) : open ? (
          <span className="squad-work-actions">
            <button type="button" className="button ghost" onClick={() => void refuse('refused', t('NodeActivityView.refuseConfirm'), t('NodeActivityView.refuse'))}>{t('NodeActivityView.refuse')}</button>
            <button type="button" className="button ghost" onClick={() => void refuse('cancelled', t('NodeActivityView.stopConfirm'), t('NodeActivityView.stop'))}>{t('NodeActivityView.stop')}</button>
          </span>
        ) : null}
      </div>
      {work.error && <p className="modal-error">{work.error.detail}</p>}
    </li>
  )
}

// A settled work's result, read-only (FR-11): the leader owns the acceptance (FR-05/D3); the
// executor's owner sees what came back and what git says of it, and nothing else.
function ResultCard({ work, peerName, squadNames, memberNames }: { work: RemoteWork; peerName: string; squadNames: Record<string, string>; memberNames: Record<string, string> }) {
  const squad = squadNames[work.squadRunId] ?? t('NodeActivity.unknownSquad')
  const member = memberNames[work.memberId]
  return (
    <li className="squad-remote-work node-activity-result" data-state={work.state}>
      <div className="squad-work-row">
        <span className="squad-work-text">
          <span className="muted">{peerName} · {squad}{member ? ` · ${member}` : ''}</span>
          {workHeadline(work.instruction)}
        </span>
        <span className="squad-work-status">
          <span className="squad-state" data-state={work.state === 'completed' ? 'done' : 'failed'}>{REMOTE_STATE[work.state]}</span>
          <span className="squad-clock">{t('NodeActivity.settledAt', { ago: agoText(work.updatedAt) })}</span>
        </span>
      </div>
      {work.result && <div className="squad-work-result"><ChatMarkdown text={work.result} /></div>}
      {work.error && <p className="modal-error">{work.error.detail}</p>}
      {work.git && (work.git.error
        ? <p className="modal-error">{t('NodeActivityView.gitError', { error: work.git.error })}</p>
        : <p className="muted squad-remote-git">{t('NodeActivityView.gitSummary', { branch: work.git.branch, commits: work.git.commits, changes: work.git.changes })}</p>)}
    </li>
  )
}

// The trail of what crossed (FR-10): read-only, newest first, with the connection's alarms marked.
function AuditSection({ events, peerName }: { events: readonly PeerAuditEvent[]; peerName(id: string | null): string }) {
  return (
    <>
      <h3 className="node-activity-heading">{t('NodeActivityView.trail')}</h3>
      {events.length === 0 && <p className="worktrees-empty muted">{t('NodeActivityView.noTrail')}</p>}
      <ul className="node-activity-trail">
        {events.map((event) => (
          <li key={event.id} className="node-activity-trail-event" data-alert={AUDIT_ALERTS.has(event.kind) || undefined}>
            <span className="squad-state" data-state={AUDIT_ALERTS.has(event.kind) ? 'failed' : 'idle'}>{AUDIT_KIND[event.kind]}</span>
            <span className="muted">{peerName(event.peerId)}</span>
            {typeof event.data.consecutive === 'number' && event.data.consecutive >= 3 && (
              <span className="muted">{t('NodeActivityView.consecutiveAlerts', { count: event.data.consecutive })}</span>
            )}
            <span className="squad-clock">{agoText(event.at)}</span>
          </li>
        ))}
      </ul>
    </>
  )
}