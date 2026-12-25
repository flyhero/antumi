import { t } from '../i18n'
import { setNodeActivityOpen } from '../core-store'
import { useWindow } from '../window-store'
import { useHosts } from '../host-scope'
import { LaptopIcon } from './icons'

// The way to the node-activity page (docs/PRD 跨主机智能体团队, FR-06/FR-10/FR-11), at the top of
// the sidebar beside the routines: what this node ran for other nodes, the settled results that
// came back, and the trail of what crossed. Gone on a core without the feature. The sidebar sits
// outside any HostScope, so the feature is asked of every host the way SquadsEntry does.
export function NodeActivityEntry() {
  const open = useWindow((s) => s.nodeActivityOpen)
  const features = useHosts((state) => state.rpc?.features)
  const supported = features.some(({ value }) => value?.includes('federated-squads'))
  if (!supported) return null
  return (
    <button type="button" className="inbox-entry" aria-current={open} aria-label={t('NodeActivityEntry.title')} title={t('NodeActivityEntry.title')} onClick={() => setNodeActivityOpen(true)}>
      <LaptopIcon />
      <span className="sidebar-navigation-label">{t('NodeActivityEntry.title')}</span>
    </button>
  )
}
