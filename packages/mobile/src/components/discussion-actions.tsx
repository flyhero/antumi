import { useCallback, useState, type ReactNode } from 'react'
import { Alert, Text } from 'react-native'
import { Archive, Pin, Trash2 } from 'lucide-react-native'
import type { Discussion } from '@antumi/protocol'
import { canArchiveDiscussion, deleteDiscussion, setDiscussionArchived, setDiscussionPinned, useDiscussions } from '../discussions'
import { t } from '../i18n'
import { useSession } from '../session'
import { type, useTheme } from '../theme'
import type { SwipeAction } from './conversation-swipe'
import { Sheet } from './sheet'
import { Button, tap } from './ui'

// Pinning, putting away and deleting a group chat from its row in the list, by a swipe or the
// sheet a long press opens. manageable: whether the phone may now; onArchived offers the undo.

export function useDiscussionActions(manageable: boolean, onArchived: (discussion: Discussion) => void): {
  open: (discussion: Discussion) => void
  swipeFor: (discussion: Discussion) => SwipeAction[] | undefined
  sheet: ReactNode
} {
  const theme = useTheme()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const selected = useDiscussions((s) => selectedId ? s.discussions[selectedId] : undefined)
  const open = useCallback((discussion: Discussion) => {
    tap()
    setSelectedId(discussion.id)
  }, [])
  const archive = async (discussion: Discussion) => {
    if (!canArchiveDiscussion(discussion)) {
      Alert.alert(t('archiveDiscussionBusy'))
      return false
    }
    const done = await setDiscussionArchived(discussion.id, true)
    if (done) onArchived(discussion)
    return done
  }
  const run = async (action: () => Promise<boolean>, closes: boolean) => {
    if (busy) return
    setBusy(true)
    const done = await action()
    setBusy(false)
    if (done && closes) setSelectedId(null)
  }
  const remove = (discussion: Discussion) => {
    const computer = useSession.getState().current
    setSelectedId(null)
    Alert.alert(t('deleteDiscussion'), t('deleteDiscussionConfirm', { title: discussion.title || t('untitled') }), [
      { text: t('close'), style: 'cancel' },
      { text: t('deleteDiscussion'), style: 'destructive', onPress: () => {
        if (useSession.getState().current === computer) void deleteDiscussion(discussion.id)
      } }
    ])
  }
  const swipeFor = (discussion: Discussion): SwipeAction[] | undefined => manageable ? [
    { key: 'archive', label: t('archive'), icon: Archive, onPress: () => void archive(discussion) },
    { key: 'delete', label: t('delete'), icon: Trash2, danger: true, onPress: () => remove(discussion) }
  ] : undefined
  const archivable = selected !== undefined && canArchiveDiscussion(selected)
  const sheet = manageable && selected ? (
    <Sheet title={selected.title || t('untitled')} onClose={() => { if (!busy) setSelectedId(null) }}>
      <Button icon={Pin} label={t(selected.pinnedAt !== null ? 'unpin' : 'pin')} disabled={busy} onPress={() => void run(() => setDiscussionPinned(selected.id, selected.pinnedAt === null), false)} />
      <Button icon={Archive} label={t('archiveDiscussion')} disabled={!archivable} busy={busy} onPress={() => void run(() => archive(selected), true)} />
      {!archivable ? <Text style={[type.caption, { color: theme.textMuted }]}>{t('archiveDiscussionBusy')}</Text> : null}
      <Button icon={Trash2} label={t('deleteDiscussion')} kind="danger" disabled={busy} onPress={() => remove(selected)} />
    </Sheet>
  ) : null
  return { open, swipeFor, sheet }
}
