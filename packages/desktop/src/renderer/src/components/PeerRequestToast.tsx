import type { Peer } from '@antumi/protocol'
import { useCore, usePerform } from '../core-store'
import { setSettingsOpen } from '../window-store'
import { t } from '../i18n'
import { pendingPeerRequests } from '../peer-requests'
import { LaptopIcon } from './icons'

// A pairing request that floats up wherever the user is (docs/PRD 跨主机智能体团队, FR-01): one
// card per unanswered request, gone the moment it is answered anywhere, since the global peers
// state carries it in. The owner answers here or follows through to the nodes settings page;
// nothing auto-dismisses — an unanswered request is not a stale error but something to decide.
export function PeerRequestToast() {
  const supported = useCore((s) => s.rpc?.features.includes('federated-squads') ?? false)
  const peers = useCore((s) => s.peers)
  const requests = supported ? pendingPeerRequests(peers) : []
  if (requests.length === 0) return null
  return (
    <div className="peer-request-cards" role="alert" aria-label={t('PeerSettings.requestNoticeAria')}>
      {requests.map((request) => <PeerRequestCard key={request.id} request={request} />)}
    </div>
  )
}

function PeerRequestCard({ request }: { request: Peer }) {
  const perform = usePerform()
  const confirm = () => {
    // The other node's identity rides in the pairing request; the owner only says yes or no.
    void perform((rpc) => rpc.call('peers.confirm', {
      requestId: request.id,
      nodeId: request.nodeId ?? '',
      publicKeyFingerprint: request.publicKeyFingerprint ?? ''
    }))
  }
  const refuse = () => void perform((rpc) => rpc.call('peers.refuse', { requestId: request.id }))
  return (
    <div className="toast peer-request-toast" role="alert" aria-atomic="true">
      <span className="toast-icon" aria-hidden="true"><LaptopIcon /></span>
      <span className="toast-message">{t('PeerSettings.requestNotice', { name: request.name })}</span>
      <button type="button" className="button small primary" onClick={confirm}>{t('PeerSettings.confirm')}</button>
      <button type="button" className="button small ghost" onClick={refuse}>{t('PeerSettings.refuse')}</button>
      <button type="button" className="button small" onClick={() => setSettingsOpen(true, 'peers')}>{t('PeerSettings.openSettings')}</button>
    </div>
  )
}
