import { useEffect, useState, type ReactElement } from 'react'
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { ChevronRight, MessageSquare, Plus, RefreshCw, Users } from 'lucide-react-native'
import { useReducedMotion } from 'react-native-reanimated'
import {
  agentCallOpen, canDelegate, checkMove, checkRedirectAgentCall, checkTaskMessage, callerReadOnly, openQuestion, squadCallOpen, taskCallOpen, taskCallsToReview, teamCallsWaitingOnUser,
  type AgentCall, type AgentCallResumeCheck, type SquadCall, type Task, type TaskCall
} from '@antumi/protocol'
import { Sheet } from '../components/sheet'
import { Markdown } from '../components/markdown'
import { AgentAvatar, Button, EmptyState, IconButton, ListGroup, ListRow, Muted, Screen, tap } from '../components/ui'
import { strings, t } from '../i18n'
import { pop, push } from '../navigation'
import {
  cancelAgentCall, cancelSquadCall, cancelTaskCall, checkResumeAgentCall, finishTask, messageTaskCall, openAgentCall, redirectAgentCall, replyToCaller,
  resumeAgentCall, steerAgentCall, supportsDelegationControl, supportsSquadCalls, supportsTaskCalls, supportsTaskManagement, useSession,
  watchAgentCalls, watchSquadCalls, watchTaskCalls
} from '../session'
import { radius, space, type, useTheme } from '../theme'

type Tab = 'all' | 'agent' | 'task' | 'team'
type Selected = { kind: 'agent' | 'task' | 'team'; id: string } | null

function stateLabel(state: string): string {
  const progress: Record<string, string> = strings.delegationProgress
  const states: Record<string, string> = strings.delegationStates
  const status: Record<string, string> = strings.status
  return progress[state] ?? states[state] ?? status[state] ?? state
}

function StateLine({ state, reducedMotion }: { state: string; reducedMotion: boolean }) {
  const theme = useTheme()
  const running = state === 'running' || state === 'starting'
  const color = state === 'awaiting' || state === 'paused' ? theme.waiting : state === 'failed' ? theme.danger
    : running ? theme.running : state === 'completed' || state === 'done' ? theme.success : theme.textMuted
  return <View style={styles.state}>
    {running && !reducedMotion ? <ActivityIndicator size="small" color={color} /> : null}
    <Text style={[type.caption, { color }]}>{stateLabel(state)}</Text>
  </View>
}

// What a conversation handed out in one place: its members, the board tasks it gave out, and the
// teams it called, each with what may be done with it now, by the computer's rules.
export function DelegationsScreen({ id }: { id: string }) {
  const theme = useTheme()
  const reducedMotion = useReducedMotion()
  const status = useSession((s) => s.status)
  const welcome = useSession((s) => s.welcome)
  const computer = useSession((s) => s.current)
  const conversation = useSession((s) => s.conversations[id])
  const tasks = useSession((s) => s.tasks)
  const operates = useSession((s) => s.welcome?.access === 'operate') && status === 'online'
  const control = useSession(supportsDelegationControl)
  const enhanced = useSession(supportsTaskManagement)
  const taskCalls = useSession(supportsTaskCalls)
  const squadCalls = useSession(supportsSquadCalls)
  const waiting = useSession((s) => s.welcome?.features.includes('team-call-waiting') ?? false)
  const [retry, setRetry] = useState(0)
  const [tab, setTab] = useState<Tab>('all')
  const [agents, setAgents] = useState<AgentCall[] | null>(null)
  const [tasksOut, setTasksOut] = useState<TaskCall[] | null>(null)
  const [teams, setTeams] = useState<SquadCall[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Selected>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [resume, setResume] = useState<AgentCallResumeCheck | null>(null)
  const online = status === 'online'
  useEffect(() => {
    setAgents(null)
    setTasksOut(null)
    setTeams(null)
    setError(null)
    if (!online) return
    const stopAgents = watchAgentCalls(id, setAgents, setError)
    const stopTasks = taskCalls ? watchTaskCalls(id, setTasksOut) : () => {}
    const stopTeams = squadCalls ? watchSquadCalls(id, setTeams, setError) : () => {}
    return () => { stopAgents(); stopTasks(); stopTeams() }
  }, [id, online, welcome, computer, retry, taskCalls, squadCalls])
  const agent = selected?.kind === 'agent' ? agents?.find((each) => each.id === selected.id) : undefined
  const call = selected?.kind === 'task' ? tasksOut?.find((each) => each.id === selected.id) : undefined
  const team = selected?.kind === 'team' ? teams?.find((each) => each.id === selected.id) : undefined
  useEffect(() => {
    setResume(null)
    setText('')
    // Resume is an operating phone's to ask about; a viewing one only reads the call.
    if (!agent || !control || !operates || !online || (agent.state !== 'failed' && agent.state !== 'cancelled')) return
    void checkResumeAgentCall(id, agent.id).then(setResume)
  }, [agent?.id, agent?.state, control, operates, online, id])
  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key)
    await action()
    setBusy(null)
    setText('')
  }
  const openTask = (taskId: string) => { setSelected(null); push({ name: 'task', id: taskId }) }
  const entries = [
    ...(agents ?? []).map((each) => ({ kind: 'agent' as const, id: each.id, at: each.createdAt })),
    ...(tasksOut ?? []).map((each) => ({ kind: 'task' as const, id: each.id, at: each.createdAt })),
    ...(teams ?? []).map((each) => ({ kind: 'team' as const, id: each.id, at: each.createdAt }))
  ].filter((each) => tab === 'all' || each.kind === tab).sort((a, b) => b.at - a.at)
  const tabs = (['all', 'agent', 'task', 'team'] as const).filter((each) => each !== 'task' || taskCalls).filter((each) => each !== 'team' || squadCalls)
  const counts = { all: (agents?.length ?? 0) + (tasksOut?.length ?? 0) + (teams?.length ?? 0), agent: agents?.length ?? 0, task: tasksOut?.length ?? 0, team: teams?.length ?? 0 }
  const loading = online && (agents === null || (taskCalls && tasksOut === null) || (squadCalls && teams === null))
  const squadTask = Boolean(conversation?.taskId && tasks[conversation.taskId]?.squadId)
  const dispatchable = Boolean(operates && control && conversation && canDelegate(conversation, squadTask))
  const back = (each: AgentCall | TaskCall | SquadCall): ReactElement => {
    const kind = 'profile' in each ? 'agent' : 'squad' in each ? 'team' : 'task'
    const name = 'profile' in each ? each.profile.name : 'squad' in each ? each.squad.name : each.title
    const summary = each.error ?? ('profile' in each ? each.result ?? each.instruction
      : 'squad' in each ? (waiting && each.waiting?.length ? t('noticeWaiting') : each.instruction) : each.name)
    return <Pressable key={each.id} accessibilityRole="button" accessibilityLabel={name} onPress={() => { tap(); setSelected({ kind, id: each.id }) }}
      style={({ pressed }) => [styles.row, { borderBottomColor: theme.border, backgroundColor: pressed ? theme.raised : 'transparent' }]}>
      {'profile' in each ? <AgentAvatar agent={each.profile.agent} size={32} />
        : <View style={[styles.icon, { backgroundColor: theme.raised }]}>{'squad' in each ? <Users size={18} color={theme.textMuted} /> : <MessageSquare size={18} color={theme.textMuted} />}</View>}
      <View style={styles.content}>
        <View style={styles.head}>
          <Text style={[type.secondary, styles.name, { color: theme.text }]} numberOfLines={2}>{name}</Text>
          <StateLine state={each.state} reducedMotion={reducedMotion} />
        </View>
        <Text numberOfLines={2} style={[type.secondary, { color: each.error ? theme.danger : theme.textMuted }]}>{summary}</Text>
      </View>
      <ChevronRight size={16} color={theme.text3} />
    </Pressable>
  }
  const taskOf = (taskId: string): Task | null => tasks[taskId] ?? null
  return (
    <Screen title={t('delegations')} onBack={pop} actions={<>
      {error ? <IconButton icon={RefreshCw} label={t('retry')} onPress={() => setRetry((value) => value + 1)} /> : null}
      {dispatchable ? <IconButton icon={Plus} label={t('dispatchDelegation')} tone="accent" onPress={() => push({ name: 'dispatchDelegation', id })} /> : null}
    </>}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabsScroll} contentContainerStyle={styles.tabs}>
        {tabs.map((each) => {
          const selectedTab = tab === each
          return <Pressable key={each} accessibilityRole="tab" accessibilityState={{ selected: selectedTab }} onPress={() => { tap(); setTab(each) }}
            style={[styles.tab, { backgroundColor: selectedTab ? theme.accentSoft : theme.raised }]}>
            <Text style={[type.caption, styles.tabText, { color: selectedTab ? theme.accent : theme.textMuted }]}>
              {each === 'all' ? t('delegationFilterAll') : each === 'agent' ? t('delegationFilterMembers') : each === 'task' ? t('delegationFilterTasks') : t('delegationFilterTeams')} · {counts[each]}
            </Text>
          </Pressable>
        })}
      </ScrollView>
      {error ? <Text accessibilityRole="alert" style={[type.secondary, { color: theme.danger }]}>{error}</Text>
        : loading ? <Muted>{t('loadingDelegations')}</Muted>
        : entries.length === 0 ? <EmptyState icon={Users} title={t('delegationNothing')} /> : null}
      <View>{entries.map((entry) => {
        const each = entry.kind === 'agent' ? agents?.find((row) => row.id === entry.id) : entry.kind === 'task' ? tasksOut?.find((row) => row.id === entry.id) : teams?.find((row) => row.id === entry.id)
        return each ? back(each) : null
      })}</View>
      {agent ? <Sheet title={agent.profile.name} onClose={() => setSelected(null)} animationType={reducedMotion ? 'none' : 'slide'}>
        <StateLine state={agent.state} reducedMotion={reducedMotion} />
        <View style={styles.section}><Muted>{t('delegationTask')}</Muted><Text selectable style={[type.secondary, { color: theme.text }]}>{agent.instruction}</Text></View>
        {agent.error ? <Text selectable style={[type.secondary, { color: theme.danger }]}>{agent.error}</Text> : null}
        {agent.result ? <View style={styles.section}><Muted>{t('delegationResult')}</Muted><Markdown text={agent.result} /></View> : null}
        {(() => {
          // The member's own question, answerable here in its caller's place, as the chat dock does.
          const asked = openQuestion(agent)?.question
          return asked ? <View style={styles.section}>
            <Muted>{t('waiterQuestion', { name: agent.profile.name })}</Muted>
            <Text selectable style={[type.secondary, { color: theme.text }]}>{asked.text}</Text>
            {asked.options.length ? <View style={styles.actions}>{asked.options.map((option) => (
              <Button key={option} label={option} busy={busy === `answer:${option}`} disabled={!operates || busy !== null}
                onPress={() => void run(`answer:${option}`, () => replyToCaller(id, agent.id, asked.id, option))} style={styles.action} />
            ))}</View> : null}
          </View> : null
        })()}
        {operates && control ? <>
          {(agent.state === 'running' || agent.state === 'awaiting' || agent.state === 'failed' || agent.state === 'cancelled') ? <TextInput value={text} onChangeText={setText} editable={busy === null} multiline maxLength={4000}
            placeholder={t(agent.state === 'failed' || agent.state === 'cancelled' ? 'resumeNotePlaceholder' : 'steerPlaceholder')} placeholderTextColor={theme.text3}
            style={[type.secondary, styles.input, { color: theme.text, backgroundColor: theme.raised, borderColor: theme.border }]} /> : null}
          {openQuestion(agent)?.question ? <Button label={t('submitAnswer')} busy={busy === 'answer'} disabled={!text.trim() || busy !== null}
            onPress={() => {
              const question = openQuestion(agent)?.question
              if (question) void run('answer', () => replyToCaller(id, agent.id, question.id, text.trim()))
            }} /> : null}
          {agentCallOpen(agent) ? <View style={styles.actions}>
            {agent.state === 'running' || agent.state === 'awaiting' ? <Button label={t('steer')} busy={busy === 'steer'} disabled={!text.trim()}
              onPress={() => void run('steer', () => steerAgentCall(id, agent.id, text.trim()))} style={styles.action} /> : null}
            {conversation && checkRedirectAgentCall(agent, { readOnly: callerReadOnly(conversation) }) === null
              ? <Button label={t('redirect')} busy={busy === 'redirect'} disabled={!text.trim()} onPress={() => void run('redirect', () => redirectAgentCall(id, agent.id, text.trim()))} style={styles.action} /> : null}
          </View> : null}
          {agent.state === 'failed' || agent.state === 'cancelled' ? <>
            {resume ? <>
              <Muted>{t('resumeHint', { attempt: agent.attempt, error: agent.error ?? '' })}</Muted>
              {resume.turnsSince > 0 || resume.redoneBy ? <Muted>{t('resumeRisk', {
                turns: resume.turnsSince, redone: resume.redoneBy ? t('resumeRedone') : t('resumeNotRedone')
              })}</Muted> : null}
            </> : null}
            <Button label={t('resume')} kind="primary" busy={busy === 'resume'} disabled={!resume || resume.blocker !== null}
              onPress={() => void run('resume', () => resumeAgentCall(id, agent.id, text.trim() || undefined))} />
          </> : null}
          {agentCallOpen(agent) ? <Button label={t('cancelDelegation')} kind="danger" busy={busy === 'cancel'}
            onPress={() => Alert.alert(t('cancelDelegation'), t('cancelDelegationConfirm', { name: agent.profile.name }), [
              { text: t('back'), style: 'cancel' },
              { text: t('cancelDelegation'), style: 'destructive', onPress: () => void run('cancel', () => cancelAgentCall(id, agent.id)) }
            ])} /> : null}
        </> : null}
        <Button label={t('openConversation')} icon={MessageSquare} onPress={() => { setSelected(null); void openAgentCall(agent) }} />
      </Sheet> : null}
      {call ? (() => {
        const linked = taskOf(call.taskId)
        const review = taskCallsToReview([call], tasks)[0]
        const messageable = operates && control && enhanced && checkTaskMessage(call, linked) === null
        return <Sheet title={call.title} onClose={() => setSelected(null)} animationType={reducedMotion ? 'none' : 'slide'}>
          <StateLine state={call.state} reducedMotion={reducedMotion} />
          <View style={styles.section}><Muted>{t('delegationTask')}</Muted><Text selectable style={[type.secondary, { color: theme.text }]}>{call.brief}</Text></View>
          {call.error ? <Text selectable style={[type.secondary, { color: theme.danger }]}>{call.error}</Text> : null}
          {call.result ? <View style={styles.section}><Muted>{t('delegationResult')}</Muted><Markdown text={call.result} /></View> : null}
          <Button label={t('openTask')} onPress={() => openTask(call.taskId)} />
          {linked?.conversationId ? <Button label={t('openConversation')} icon={MessageSquare}
            onPress={() => {
              const conversationId = linked?.conversationId
              if (conversationId) { setSelected(null); push({ name: 'chat', id: conversationId }) }
            }} /> : null}
          {messageable ? <>
            <TextInput value={text} onChangeText={setText} editable={busy === null} multiline maxLength={4000}
              placeholder={t('messageTaskPlaceholder')} placeholderTextColor={theme.text3}
              style={[type.secondary, styles.input, { color: theme.text, backgroundColor: theme.raised, borderColor: theme.border }]} />
            <Button label={t('messageTask')} busy={busy === 'message'} disabled={!text.trim()} onPress={() => void run('message', () => messageTaskCall(id, call.id, text.trim()))} />
          </> : null}
          {review && operates ? <Button label={t('accept')} kind="primary" busy={busy === 'accept'} disabled={!review.acceptable} onPress={() => void run('accept', () => finishTask(call.taskId))} /> : null}
          {operates && control && enhanced && taskCallOpen(call) ? <Button label={t('cancelTask')} kind="danger" busy={busy === 'cancelTask'}
            onPress={() => Alert.alert(t('cancelTask'), t('cancelTaskConfirm', { title: call.title, stops: '' }), [
              { text: t('back'), style: 'cancel' },
              { text: t('cancelTask'), style: 'destructive', onPress: () => void run('cancelTask', () => cancelTaskCall(id, call.id)) }
            ])} /> : null}
        </Sheet>
      })() : null}
      {team ? <Sheet title={team.squad.name} onClose={() => setSelected(null)} animationType={reducedMotion ? 'none' : 'slide'}>
        <StateLine state={team.state} reducedMotion={reducedMotion} />
        <View style={styles.section}><Muted>{t('delegationTask')}</Muted><Text selectable style={[type.secondary, { color: theme.text }]}>{team.instruction}</Text></View>
        {team.error ? <Text selectable style={[type.secondary, { color: theme.danger }]}>{team.error}</Text> : null}
        {team.result ? <View style={styles.section}><Muted>{t('delegationResult')}</Muted><Markdown text={team.result} /></View> : null}
        {waiting && team.waiting?.length ? <ListGroup title={t('noticeWaiting')}>
          {teamCallsWaitingOnUser([team]).map(({ conversationId, member }) => (
            <ListRow key={conversationId} title={member.name} onPress={() => { setSelected(null); push({ name: 'chat', id: conversationId }) }} />
          ))}
        </ListGroup> : null}
        <Button label={t('openTask')} onPress={() => openTask(team.taskId)} />
        {operates && (() => {
          const linked = taskOf(team.taskId)
          return linked?.status === 'review' && checkMove(linked, 'done') === null
            ? <Button label={t('accept')} kind="primary" busy={busy === 'acceptTeam'} onPress={() => void run('acceptTeam', () => finishTask(team.taskId))} /> : null
        })()}
        {operates && control && squadCallOpen(team) ? <Button label={t('cancelSquadCall')} kind="danger" busy={busy === 'cancelTeam'}
          onPress={() => Alert.alert(t('cancelSquadCall'), t('cancelSquadCallConfirm', { name: team.squad.name }), [
            { text: t('back'), style: 'cancel' },
            { text: t('cancelSquadCall'), style: 'destructive', onPress: () => void run('cancelTeam', () => cancelSquadCall(id, team.id)) }
          ])} /> : null}
      </Sheet> : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingVertical: space.md, borderBottomWidth: StyleSheet.hairlineWidth },
  content: { flex: 1, gap: space.xs },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  name: { flex: 1, fontWeight: '600' },
  state: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  section: { gap: space.sm },
  icon: { width: 32, height: 32, borderRadius: radius.sm, alignItems: 'center', justifyContent: 'center' },
  tabsScroll: { marginHorizontal: -space.lg },
  tabs: { flexDirection: 'row', gap: space.sm, paddingHorizontal: space.lg },
  tab: { borderRadius: radius.pill, paddingHorizontal: 13, paddingVertical: 8 },
  tabText: { fontWeight: '600' },
  input: { minHeight: 72, textAlignVertical: 'top', borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.md },
  actions: { flexDirection: 'row', gap: space.sm },
  action: { flex: 1 }
})
