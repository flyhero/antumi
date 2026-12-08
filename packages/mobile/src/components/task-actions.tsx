import { useRef, useState } from 'react'
import { Alert, StyleSheet, TextInput, View } from 'react-native'
import { Check, ClipboardCheck, ClipboardList, MessageSquare, Play, RotateCcw, Search, Trash2, Undo2, X, type LucideIcon } from 'lucide-react-native'
import type { ChatPermissionMode, StartBlocker, Task } from '@antumi/protocol'
import { t } from '../i18n'
import { pop, push, useNavigation } from '../navigation'
import { cancelTask, deleteTask, finishTask, redoTask, reopenTask, startTask, submitTask, supportsTaskManagement, useSession } from '../session'
import { taskActionKeys, type TaskActionKey } from '../task-actions'
import { taskRedoneAs } from '../task-list'
import { dependenciesOf, startBlockerOf, startModeOf } from '../task-start'
import { radius, space, type, useTheme } from '../theme'
import { taskProfileBlockerText } from './task-form'
import { Button, Muted, confirmTap } from './ui'

function startAction(mode: ChatPermissionMode | undefined): { label: string; icon: LucideIcon } {
  if (mode === 'plan') return { label: t('startPlanning'), icon: ClipboardList }
  if (mode === 'readOnly') return { label: t('startAnalysis'), icon: Search }
  return { label: t(mode ? 'executeDirectly' : 'startTask'), icon: Play }
}

function blockerText(blocker: StartBlocker | null): string | null {
  switch (blocker) {
    case 'missing-repo': return t('needsRepo')
    case 'missing-agent': return t('needsAgent')
    case 'dependencies-unfinished': return t('needsDependencies')
    case 'planning': return t('planningWaits')
    case 'not-pending': return null
    default: return taskProfileBlockerText(blocker)
  }
}

// One set of actions for the board sheet and the task page. Keep the sheet (and the user's reason)
// on failures, and do not move a screen the user already left while the computer was working.
export function TaskActions({ task, dismiss, onDeleted }: { task: Task; dismiss?: () => void; onDeleted?: () => void }) {
  const theme = useTheme()
  const tasks = useSession((s) => s.tasks)
  const agents = useSession((s) => s.agents)
  const turn = useSession((s) => task.conversationId ? s.conversations[task.conversationId]?.chat?.turn ?? null : null)
  const operates = useSession((s) => s.status === 'online' && s.welcome?.access === 'operate')
  const enhanced = useSession(supportsTaskManagement)
  const [busy, setBusy] = useState<TaskActionKey | null>(null)
  const runningAction = useRef(false)
  const [confirming, setConfirming] = useState<'redo' | 'cancel' | null>(null)
  const [reason, setReason] = useState('')
  const dependencies = dependenciesOf(task, tasks)
  const blocker = startBlockerOf(task, tasks, agents)
  // Core chooses the mode of a saved agent where the task has no pick. Only force plan if it
  // cannot run yet, otherwise the phone would override the agent's saved permission mode.
  const canPickMode = task.launch.permissionMode || !task.profileId || dependencies.some((each) => each.status !== 'done')
  const mode = canPickMode ? startModeOf(task, tasks) : undefined
  const keys = taskActionKeys({ task, dependencies, turn, redoneAs: enhanced ? taskRedoneAs(task.id, Object.values(tasks)) : null, startBlocker: blocker })
    .filter((key) => key === 'open' || (operates && (enhanced || key === 'start' || key === 'accept' || key === 'cancel')))
  const conversationId = task.conversationId ?? task.sourceInvestigationConversationId
  const go = (id: string) => { dismiss?.(); push({ name: 'chat', id }) }
  const run = async <T,>(kind: TaskActionKey, act: () => Promise<T>, then?: (result: T) => void) => {
    if (runningAction.current) return
    runningAction.current = true
    const route = useNavigation.getState().stack.at(-1)
    confirmTap()
    setBusy(kind)
    try {
      const result = await act()
      if (result && useNavigation.getState().stack.at(-1) === route) {
        setConfirming(null)
        setReason('')
        if (then) then(result)
        else dismiss?.()
      }
    } finally { runningAction.current = false; setBusy(null) }
  }
  const warning = t('cancelTaskConfirm', { title: task.title, stops: task.status === 'running' ? t('agentWillStop') : '' })
  const cancelOrRedo = (kind: 'redo' | 'cancel') => {
    if (enhanced) { setReason(''); setConfirming(kind); return }
    Alert.alert(t('cancelTask'), warning, [
      { text: t('back'), style: 'cancel' },
      { text: t('cancelTask'), style: 'destructive', onPress: () => void run('cancel', () => cancelTask(task.id)) }
    ])
  }
  const buttons: Record<TaskActionKey, { label: string; icon: LucideIcon; kind?: 'primary' | 'danger'; onPress: () => void }> = {
    start: { ...startAction(mode), kind: 'primary', onPress: () => void run('start', () => startTask(task, mode), (started) => {
      if (started?.conversationId) go(started.conversationId)
      else dismiss?.()
    }) },
    open: { label: t('openConversation'), icon: MessageSquare, onPress: () => { if (conversationId) go(conversationId) } },
    submit: { label: t('submitTask'), icon: ClipboardCheck, kind: 'primary', onPress: () => void run('submit', () => submitTask(task.id)) },
    accept: { label: t(task.status === 'review' ? 'accept' : 'markDone'), icon: Check, kind: task.status === 'review' ? 'primary' : undefined, onPress: () => void run('accept', () => finishTask(task.id)) },
    handoff: { label: t('handOffTask'), icon: Undo2, onPress: () => { dismiss?.(); push({ name: 'handoff', id: task.id, kind: 'task' }) } },
    redo: { label: t('redoTask'), icon: RotateCcw, onPress: () => cancelOrRedo('redo') },
    reopen: { label: t('reopenTask'), icon: RotateCcw, onPress: () => void run('reopen', () => reopenTask(task.id)) },
    cancel: { label: t('cancelTask'), icon: X, kind: 'danger', onPress: () => cancelOrRedo('cancel') },
    delete: { label: t('deleteTask'), icon: Trash2, kind: 'danger', onPress: () => Alert.alert(t('deleteTask'), t('deleteTaskConfirm', { title: task.title }), [
      { text: t('back'), style: 'cancel' },
      { text: t('deleteTask'), style: 'destructive', onPress: () => void run('delete', () => deleteTask(task.id), () => { if (onDeleted) onDeleted(); else dismiss?.() }) }
    ]) }
  }
  // The task changed while the reason was being written: offer it only while it still applies.
  if (confirming && keys.includes(confirming)) {
    const kind = confirming
    const label = kind === 'redo' ? t('redoTask') : t('cancelTask')
    return <View style={styles.actions}>
      <Muted>{kind === 'redo' ? t('redoTaskConfirm') : warning}</Muted>
      <TextInput value={reason} onChangeText={setReason} multiline maxLength={500} editable={busy === null} autoFocus
        placeholder={t('taskReasonPlaceholder')} placeholderTextColor={theme.text3} accessibilityLabel={t('taskReasonPlaceholder')}
        style={[type.secondary, styles.input, { color: theme.text, backgroundColor: theme.raised }]} />
      <Button label={label} kind="danger" busy={busy === kind} onPress={() => {
        if (kind === 'redo') void run('redo', () => redoTask(task.id, reason.trim()))
        else void run('cancel', () => cancelTask(task.id, reason.trim()))
      }} wide />
      <Button label={t('back')} disabled={busy !== null} onPress={() => setConfirming(null)} wide />
    </View>
  }
  return <View style={styles.actions}>
    {operates && blockerText(blocker) ? <Muted>{blockerText(blocker)}</Muted> : null}
    {keys.map((key) => <Button key={key} {...buttons[key]} busy={busy === key} disabled={busy !== null} wide />)}
  </View>
}

const styles = StyleSheet.create({
  actions: { gap: space.sm },
  input: { minHeight: 72, textAlignVertical: 'top', borderRadius: radius.md, padding: space.md }
})
