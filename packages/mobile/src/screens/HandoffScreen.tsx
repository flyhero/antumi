import { useState } from 'react'
import { ActivityIndicator, Alert, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { ArrowUp } from 'lucide-react-native'
import { checkTaskHandoff, type Conversation } from '@antumi/protocol'
import { AgentPicker, StartOptionsGroup, modelText, useReadyAgents, useStartOptions } from '../components/pickers'
import { QuotaWarning, useNow } from '../components/quota'
import { Muted, Screen, confirmTap } from '../components/ui'
import { t } from '../i18n'
import { agentName } from '../labels'
import { pop, push, useNavigation } from '../navigation'
import { exhaustedText } from '../quota-text'
import { canHandOff, handOff, handOffTask, supportsTaskManagement, useSession } from '../session'
import { dependenciesOf } from '../task-start'
import { radius, space, type, useTheme } from '../theme'

// Whether a conversation's agent is the user's to change, as on the computer: saved agents, group
// chat members, helpers and squads keep theirs, and a task's chat goes to another agent with its task.
export function handOffable(conversation: Conversation): boolean {
  return !conversation.taskId && !conversation.profile && !conversation.discussionId && !conversation.helperOf
    && !conversation.squadRunId && !conversation.parentConversationId && !conversation.archivedAt
}

// The chat, or the task's chat, goes on with another agent in the same folders, handed what was said
// and the note. A task still being planned only plans, whoever takes it over.
export function HandoffScreen({ id, kind = 'conversation' }: { id: string; kind?: 'conversation' | 'task' }) {
  const theme = useTheme()
  const task = useSession((s) => kind === 'task' ? s.tasks[id] : undefined)
  const tasks = useSession((s) => s.tasks)
  const conversation = useSession((s) => s.conversations[kind === 'task' ? task?.conversationId ?? '' : id])
  const operates = useSession((s) => s.status === 'online' && s.welcome?.access === 'operate')
  const enhanced = useSession(supportsTaskManagement)
  const from = task?.agent ?? conversation?.agent ?? null
  const { agents, agent, backend, setAgent, agentsFailed, retryAgents } = useReadyAgents(from ?? undefined)
  const planning = task?.status === 'pending'
  const options = useStartOptions(agent, { backend, modelProvider: conversation?.modelProvider, mode: conversation?.chatOptions?.permissionMode,
    ...(planning ? { lockMode: 'plan' } : {}) })
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const usage = useSession((s) => s.usage)
  const providers = useSession((s) => s.providers)
  const now = useNow()
  const title = kind === 'task' ? task?.title : conversation?.title
  if (kind === 'task' ? !task : !conversation) return <Screen title={t('handoff')} onBack={pop}><Muted>{t(kind === 'task' ? 'taskGone' : 'noConversations')}</Muted></Screen>
  // On a provider the agent's own account is not what it spends; check the provider's plan instead.
  const exhausted = options?.modelProvider
    ? exhaustedText(providers.find((each) => each.id === options.modelProvider)?.planUsage, modelText(options.model), now)
    : agent ? exhaustedText(usage?.find((each) => each.agent === agent), modelText(options?.model), now) : null
  const blocker = task ? checkTaskHandoff(task, dependenciesOf(task, tasks), conversation?.chat?.turn ?? null) : null
  const allowed = task ? enhanced && !task.profileId && !task.squadId && blocker === null
    : conversation && canHandOff() && handOffable(conversation)
  const ready = operates && Boolean(allowed && agent && options && !options.loading && (!planning || options.modes.includes('plan'))) && !busy
  const go = async (stopRunning: boolean) => {
    if (!ready || !agent || !options) return
    const route = useNavigation.getState().stack.at(-1)
    const choice = { agent, note: note.trim(), permissionMode: options.mode, ...options.picked }
    confirmTap()
    setBusy(true)
    try {
      if (task) {
        const done = await handOffTask(task.id, choice)
        if (done && useNavigation.getState().stack.at(-1) === route) {
          pop()
          if (done.conversationId) push({ name: 'chat', id: done.conversationId })
        }
      } else if (await handOff(id, { ...choice, stopRunning }) && useNavigation.getState().stack.at(-1) === route) pop()
    } finally { setBusy(false) }
  }
  const submit = () => {
    if (!ready || !agent) return
    if (kind === 'task') return void go(false)
    // A turn under way, or work left in the background, ends with the agent doing it.
    if (!conversation) return
    const running = conversation.sessionId !== null && conversation.chat?.turn !== 'idle'
    if (!running) return void go(false)
    Alert.alert(t('handoff'), t('stopAndHandOffConfirm', { from: agentName(conversation.agent), to: agentName(agent) }), [
      { text: t('back'), style: 'cancel' },
      { text: t('stopAndHandOff'), style: 'destructive', onPress: () => void go(true) }
    ])
  }
  return (
    <Screen title={t('handoff')} subtitle={title || undefined} onBack={() => pop()}>
      <View style={[styles.composer, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <TextInput
          style={[type.body, styles.input, { color: theme.text }]}
          placeholder={t('handoffNotePlaceholder')}
          placeholderTextColor={theme.text3}
          value={note}
          onChangeText={setNote}
          multiline
        />
        <View style={styles.bar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('handoff')}
            disabled={!ready}
            onPress={submit}
            style={[styles.send, { backgroundColor: ready ? theme.accent : theme.raised }]}
          >
            {busy ? <ActivityIndicator color={theme.accentText} /> : <ArrowUp size={20} color={ready ? theme.accentText : theme.text3} strokeWidth={2.4} />}
          </Pressable>
        </View>
      </View>
      {kind === 'task' && !allowed
        ? <Muted>{t(task?.profileId || task?.squadId ? 'handoffUnavailable' : !enhanced ? 'handoffVersion'
          : blocker === 'chat-busy' ? 'handoffBusy' : blocker === 'no-chat' ? 'taskHandoffNeedsChat' : 'handoffBlocked')}</Muted>
        : <Muted>{kind === 'task' && task?.status === 'pending' ? t('planningWaits') : t('handoffHint', { agent: from ? agentName(from) : '' })}</Muted>}
      <AgentPicker title={t('handOffTo')} agents={agents} agent={agent} onPick={setAgent} failed={agentsFailed} onRetry={retryAgents} empty={t('noOtherAgents')} />
      {exhausted ? <QuotaWarning text={exhausted} /> : null}
      {agent && options ? <StartOptionsGroup agent={agent} options={options} /> : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  composer: { borderRadius: radius.xl, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm, gap: space.sm },
  input: { minHeight: 72, maxHeight: 220, textAlignVertical: 'top', paddingHorizontal: space.xs, paddingVertical: 0 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  send: { width: 36, height: 36, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', marginLeft: 'auto' }
})
