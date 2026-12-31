import { cleanableOnceAway } from '@antumi/protocol'
import { t } from './i18n'
import { showError } from './window-store'
import { reasonText } from './labels'
import { cleanWorktrees } from './worktree-store'
import { joinSemicolons } from './text-punctuation'
import { coreOf } from './hosts'
import type { HostKey } from '../../shared/backend-location'

// Whether core cleans an archived conversation's worktree and lays it out again when it is taken out.
export function archivedWorktreesSupported(host: HostKey | null): boolean {
  const features = coreOf(host).getState().rpc?.features
  return !!features?.includes('worktree-safe-clean') && features.includes('archived-worktrees')
}

export type WorktreeOffer = { path: string; cleanId: string }

// Read from core as it stands: the list kept for the status bar may predate the conversation.
// Only theirs, as looking at every worktree takes seconds; an older core lists every one anyway.
// delegates: the members going with them, whose worktrees core lists under the member's id.
export async function worktreesToOffer(host: HostKey | null, conversationIds: readonly string[], delegates: readonly string[] = []): Promise<WorktreeOffer[]> {
  const { own, delegated } = await worktreesToOfferByOwner(host, conversationIds, delegates)
  return [...own, ...delegated]
}

// The same, telling theirs from their members': only theirs are laid out again when taken out.
export async function worktreesToOfferByOwner(host: HostKey | null, conversationIds: readonly string[], delegates: readonly string[] = []): Promise<{ own: WorktreeOffer[]; delegated: WorktreeOffer[] }> {
  const rpc = coreOf(host).getState().rpc
  if (!rpc || !archivedWorktreesSupported(host)) return { own: [], delegated: [] }
  const list = await rpc.call('worktrees.list', { conversationIds: [...conversationIds, ...delegates] }).catch(() => null)
  if (!list) return { own: [], delegated: [] }
  const offer = (id: string, member = false) => cleanableOnceAway(list, id, member).flatMap((path) => {
    const cleanId = list.find((row) => row.path === path)?.cleanId
    return cleanId ? [{ path, cleanId }] : []
  })
  return { own: conversationIds.flatMap((id) => offer(id)), delegated: delegates.flatMap((id) => offer(id, true)) }
}

// Cleans them, saying which stayed and why; true when every one went.
export async function cleanAway(host: HostKey | null, offers: readonly WorktreeOffer[]): Promise<boolean> {
  if (!offers.length) return false
  const results = await cleanWorktrees(host, offers.map((item) => item.path), false, undefined, offers.map((item) => item.cleanId))
  if (!results) return false
  const failed = results.filter((result) => !result.removed)
  if (failed.length > 0) {
    const reasons = [...new Set(failed.map((result) => reasonText(result.reason ?? 'worktree-failed', result.reason ?? '')))]
    showError(t('WorktreeManager.worktreesWereNotCleaned', { value1: failed.length, value2: joinSemicolons(reasons) }))
  }
  return failed.length === 0
}
