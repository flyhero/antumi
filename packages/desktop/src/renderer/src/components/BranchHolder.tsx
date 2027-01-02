import type { BranchHolder } from '@antumi/protocol'
import { t } from '../i18n'
import { selectConversation, useCore, useHostKey } from '../core-store'
import { revealFile } from '../desktop-bridge'
import { FILE_MANAGER } from '../file-actions'
import { archivedWorktreesSupported, cleanAway, worktreesToOffer } from '../conversation-worktrees'
import type { HostKey } from '../../../shared/backend-location'

export function folderName(folder: string): string {
  return folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder
}

// Where a branch is checked out instead, by whose it is rather than by folder: Antumi's worktrees
// are all named after the repo, so a folder name alone cannot tell them from the repo itself.
export function holderLabel(folder: string, holder: BranchHolder | undefined): string {
  if (holder?.kind === 'main') return t('BranchHolder.inMainFolder')
  if (holder?.kind === 'conversation' && holder.title) return t(holder.archived ? 'BranchHolder.inArchivedConversation' : 'BranchHolder.inConversation', { title: holder.title })
  return t('ConversationBranches.in', { value1: folderName(folder) })
}

export function heldBranchText(host: HostKey, branch: string, folder: string, holder: BranchHolder | undefined): string {
  if (holder?.kind === 'conversation') {
    const archived = holder.archived ? (holder.managed && archivedWorktreesSupported(host) ? 'BranchHolder.heldByArchivedConversationCleanable' : 'BranchHolder.heldByArchivedConversation') : 'BranchHolder.heldByConversation'
    return t(archived, { branch, title: holder.title ?? folderName(folder) })
  }
  return holder?.kind === 'main' ? t('BranchHolder.heldByMainFolder', { branch }) : t('BranchHolder.heldElsewhere', { branch, folder })
}

// Why a branch cannot be switched to, said when it is picked, and what frees it: git checks a
// branch out in one folder at a time. `onLeave` closes what showed it before going elsewhere; an
// archived conversation's worktree can be cleaned on the spot, then `onFreed` switches.
export function HeldBranchNote({ branch, folder, holder, onLeave, onFreed }: { branch: string; folder: string; holder: BranchHolder | undefined; onLeave: () => void; onFreed?: () => void }) {
  const host = useHostKey()
  const known = useCore((s) => (holder?.conversationId ? Boolean(s.conversations[holder.conversationId]) : false))
  const reveal = <button type="button" className="link-button" onClick={() => void revealFile(host, [folder])}>{t('FileMenu.showIn', { FILE_MANAGER: FILE_MANAGER() })}</button>
  if (holder?.kind === 'conversation' && holder.conversationId) {
    const id = holder.conversationId
    return (
      <div className="branch-held-note" role="status">
        <p>{heldBranchText(host, branch, folder, holder)}</p>
        <div className="branch-held-actions">
          {holder.archived && holder.managed && onFreed && archivedWorktreesSupported(host) && <button type="button" className="link-button" onClick={() => void worktreesToOffer(host, [id]).then((offers) => cleanAway(host, offers.filter((item) => item.path === folder))).then((freed) => { if (freed) onFreed() })}>{t('BranchHolder.cleanAndSwitch')}</button>}
          {known && <button type="button" className="link-button" onClick={() => { onLeave(); selectConversation(id) }}>{t('WorktreeManager.openConversation')}</button>}
          {reveal}
        </div>
      </div>
    )
  }
  return (
    <div className="branch-held-note" role="status">
      <p>{heldBranchText(host, branch, folder, holder)}</p>
      <div className="branch-held-actions">{reveal}</div>
    </div>
  )
}
