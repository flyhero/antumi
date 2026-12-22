import { useEffect, useState } from 'react'
import { MAX_REMOTE_WORK_RETRIES, PEER_AUDIT_KINDS, remoteWorkOpen, type Peer, type PeerAuditEvent, type PeerAuditKind, type RemoteWork } from '@antumi/protocol'
import { localized, t } from '../i18n'
import { askConfirm } from '../confirm-dialog'
import { perform, setNodeActivityKindFilter, setNodeActivityPeerFilter, useCore } from '../core-store'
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
  remote_work_failed: t('NodeActivity.kindFailed'), remote_config_edit: t('NodeActivity.kindConfigEdit'), remote_config_synced: t('NodeActivity.kindConfigSynced'),
  config_conflict: t('NodeActivity.kindConfigConflict'), permission_widened: t('NodeActivity.kindPermissionWidened'),
  question_forwarded: t('NodeActivity.kindQuestionForwarded'), approval_handled: t('NodeActivity.kindApprovalHandled'), auto_confirmed: t('NodeActivity.kindAutoConfirmed'),
  branch_fetch_failed: t('NodeActivity.kindBranchFetchFailed'), rate_limited: t('NodeActivity.kindRateLimited'),
  node_id_mismatch: t('NodeActivity.kindNodeIdMismatch'), replay_refused: t('NodeActivity.kindReplayRefused')
}))
// The trail's alarms (FR-10): a limit reached and a node identity mismatch are the connection's
// own security events, marked where the trail lists them.
const AUDIT_ALERTS: ReadonlySet<PeerAuditKind> = new Set(['rate_limited', 'node_id_mismatch', 'replay_refused'])

export function NodeActivityView() {
  const rpc = useCore((s) => s.rpc)
  const works = useCore((s) => s.nodeActivityWorks)
  const audit = useCore((s) => s.nodeActivityAudit)
  const peerFilter = useCore((s) => s.nodeActivityPeerId)
  const kindFilter = useCore((s) => s.nodeActivityKind)
  const [peers, setPeers] = useState<Peer[]>([])
  const [squadNames, setSquadNames] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!rpc) return
    let live = true
    void perform<Peer[]>((rpc) => rpc.call('peers.list', {})).then((next) => { if (live && next) setPeers(next) })
    void perform<{ id: string; name: string }[]>((rpc) => rpc.call('squads.list', {})).then((next) => { if (live && next) setSquadNames(Object.fromEntries(next.map((squad) => [squad.id, squad.name]))) })
    return () => { live = false }
  }, [rpc])
  const peerName = (id: string | null) => peers.find((peer) => peer.id === id)?.name ?? t('NodeActivity.unknownPeer')
  const shownWorks = works.filter((work) => !peerFilter || work.peerId === peerFilter)
  const shownAudit = audit.filter((event) => (!peerFilter || event.peerId === peerFilter) && (!kindFilter || event.kind === kindFilter))
  const settled = shownWorks.filter((work) => !remoteWorkOpen(work) && work.result !== null)
  const running = shownWorks.filter((work) => remoteWorkOpen(work))
  return (
    <section className="worktrees-page node-activity-page" aria-label={t('NodeActivityView.title')}>
      <header className="worktrees-header">
        <div className="worktrees-heading">
          <h2>{t('NodeActivityView.title')}</h2>
          <p className="muted">{t('NodeActivityView.subtitle')}</p>
        </div>
        <div className="mobile-inline-form">
          <select className="input" value={peerFilter ?? ''} aria-label={t('NodeActivityView.peerFilter')} onChange={(event) => setNodeActivityPeerFilter(event.target.value || null)}>
            <option value="">{t('NodeActivityView.allPeers')}</option>
            {peers.map((peer) => <option key={peer.id} value={peer.id}>{peer.name}</option>)}
          </select>
          <select className="input" value={kindFilter ?? ''} aria-label={t('NodeActivityView.kindFilter')} onChange={(event) => setNodeActivityKindFilter(event.target.value || null)}>
            <option value="">{t('NodeActivityView.allKinds')}</option>
            {PEER_AUDIT_KINDS.map((kind) => <option key={kind} value={kind}>{AUDIT_KIND[kind]}</option>)}
          </select>
        </div>
      </header>
      <WorkSection works={shownWorks} running={running} settled={settled} peerName={peerName} squadNames={squadNames} />
      <AuditSection events={shownAudit} peerName={peerName} />
    </section>
  )
}

// What this node ran for another node (FR-06): open works carry the executor's hand — refuse this
// dispatch or stop this node's session; settled ones show what git says of where they ended.
function WorkSection({ works, running, settled, peerName, squadNames }: {
  works: readonly RemoteWork[]
  running: readonly RemoteWork[]
  settled: readonly RemoteWork[]
  peerName(id: string | null): string
  squadNames: Record<string, string>
}) {
  return (
    <>
      <h3 className="node-activity-heading">{t('NodeActivityView.work')}</h3>
      {running.length === 0 && settled.length === 0 && <p className="worktrees-empty muted">{t('NodeActivityView.noWorks')}</p>}
      <ul className="squad-remote-works">
        {running.map((work) => <WorkRow key={work.id} work={work} peerName={peerName(work.peerId)} />)}
      </ul>
      {settled.length > 0 && (
        <>
          <h3 className="node-activity-heading">{t('NodeActivityView.results')}</h3>
          <ul className="squad-remote-works">
            {settled.map((work) => <ResultCard key={work.id} work={work} peerName={peerName(work.peerId)} squadNames={squadNames} />)}
          </ul>
        </>
      )}
    </>
  )
}

function WorkRow({ work, peerName }: { work: RemoteWork; peerName: string }) {
  const open = remoteWorkOpen(work)
  const exhausted = work.attempts >= MAX_REMOTE_WORK_RETRIES + 1
  const refuse = async (reason: 'refused' | 'cancelled', message: string, confirm: string) => {
    if (!await askConfirm({ message, confirm, danger: true })) return
    await perform((rpc) => rpc.call('remoteWorks.refuse', { id: work.id, reason }))
  }
  return (
    <li className="squad-remote-work" data-state={work.state}>
      <div className="squad-work-row">
        <span className="squad-work-text">
          <span className="muted">{peerName}</span>
          {workHeadline(work.instruction)}
        </span>
        <span className="squad-work-status">
          <span className="squad-state" data-state={open ? 'running' : 'done'}>{REMOTE_STATE[work.state]}</span>
          <span className="squad-clock">{t('NodeActivity.attempts', { value1: work.attempts, value2: MAX_REMOTE_WORK_RETRIES + 1 })}</span>
          {exhausted && <span className="muted">{t('NodeActivity.retryExhausted')}</span>}
        </span>
        {open && (
          <span className="squad-work-actions">
            <button type="button" className="button ghost" onClick={() => void refuse('refused', t('NodeActivityView.refuseConfirm'), t('NodeActivityView.refuse'))}>{t('NodeActivityView.refuse')}</button>
            <button type="button" className="button ghost" onClick={() => void refuse('cancelled', t('NodeActivityView.stopConfirm'), t('NodeActivityView.stop'))}>{t('NodeActivityView.stop')}</button>
          </span>
        )}
      </div>
      {work.error && <p className="modal-error">{work.error.detail}</p>}
    </li>
  )
}

// A settled work's result, read-only (FR-11): the leader owns the acceptance (FR-05/D3); the
// executor's owner sees what came back and what git says of it, and nothing else.
function ResultCard({ work, peerName, squadNames }: { work: RemoteWork; peerName: string; squadNames: Record<string, string> }) {
  const squad = squadNames[work.squadRunId] ?? t('NodeActivity.unknownSquad')
  return (
    <li className="squad-remote-work node-activity-result" data-state={work.state}>
      <div className="squad-work-row">
        <span className="squad-work-text">
          <span className="muted">{peerName} · {squad}</span>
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
            <span className="squad-clock">{agoText(event.at)}</span>
          </li>
        ))}
      </ul>
    </>
  )
}