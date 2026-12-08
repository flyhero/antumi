import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Text } from 'react-native'
import { Archive, Bot, MessageSquare, Pencil, Plus, RotateCcw, Trash2, Users } from 'lucide-react-native'
import { conversationAsking, conversationWaiting, conversationWorking, type AgentKind, type AgentWork, type Conversation } from '@antumi/protocol'
import { AgentAvatar, EmptyState, FloatingButton, IconButton, ListGroup, ListRow, Muted, Screen, type AvatarStatus } from '../components/ui'
import { askConfirm } from '../components/confirm'
import { handedOutKey, handedOutTarget, workEmpty, workGroups, workHandedOutText, workHandedOutWaits, workRunText, workRunWaits } from '../agent-work'
import { archivedAgents, homeOf, listedAgents } from '../handed-out'
import { ago, strings, t } from '../i18n'
import { agentName, modeName } from '../labels'
import { pop, push } from '../navigation'
import { agentManagementSupported, agentProfileDeletionBlockers, agentWork, archiveAgentProfile, canOperate, deleteAgentProfile, openAgentCall, openAgentHome, refresh, teamsSupported, useSession } from '../session'
import { type, useTheme } from '../theme'

function statusOf(conversation: Conversation | null): AvatarStatus {
  if (!conversation) return null
  return conversationWaiting(conversation) || conversationAsking(conversation) ? 'waiting' : conversationWorking(conversation) ? 'running' : null
}

// The computer's saved agents, each a way to its home conversation and what it has on its hands.
// A phone that operates and a core that says mobile-agent-management may make and change them too.
export function AgentsScreen() {
  const theme = useTheme()
  const agents = useSession((s) => s.agents)
  const conversations = useSession((s) => s.conversations)
  const online = useSession((s) => s.status === 'online')
  const management = useSession(agentManagementSupported)
  const teams = useSession(teamsSupported)
  const listed = useMemo(() => listedAgents(agents ?? []), [agents])
  const archived = useMemo(() => archivedAgents(agents ?? []), [agents])
  const canManage = online && canOperate() && management
  return (
    <Screen large title={t('agents')} onBack={() => pop()} onRefresh={online ? refresh : undefined}
      floating={canManage ? <FloatingButton icon={Plus} label={t('newAgent')} onPress={() => push({ name: 'agentForm' })} /> : undefined}>
      {teams ? <ListGroup>
        <ListRow leading={<Users size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('teams')} subtitle={t('teamEntryHint')} onPress={() => push({ name: 'teams' })} />
      </ListGroup> : null}
      {agents === null ? <Muted>{t('loadingAgents')}</Muted> : listed.length === 0 && archived.length === 0 ? <EmptyState icon={Bot} title={t('noSavedAgents')} /> : <>
        {listed.length > 0 ? <ListGroup>
          {listed.map((profile) => (
            <ListRow key={profile.id} leading={<AgentAvatar agent={profile.agent} status={statusOf(homeOf(profile, conversations))} />}
              title={profile.name} subtitle={profile.description?.trim() || agentName(profile.agent)} onPress={() => push({ name: 'agent', id: profile.id })} />
          ))}
        </ListGroup> : null}
        {archived.length > 0 ? <ListGroup title={`${t('agentArchivedLabel')} · ${archived.length}`}>
          {archived.map((profile) => (
            <ListRow key={profile.id} leading={<AgentAvatar agent={profile.agent} />}
              title={profile.name} subtitle={profile.description?.trim() || agentName(profile.agent)} onPress={() => push({ name: 'agent', id: profile.id })} />
          ))}
        </ListGroup> : null}
      </>}
    </Screen>
  )
}

// One saved agent: what it is, its home conversation, and its work as its page on the computer
// lists it. Archiving, restoring and deleting are the phone's where the computer allows it.
export function AgentScreen({ id }: { id: string }) {
  const theme = useTheme()
  const profile = useSession((s) => s.agents?.find((each) => each.id === id))
  const conversations = useSession((s) => s.conversations)
  const tasks = useSession((s) => s.tasks)
  const online = useSession((s) => s.status === 'online')
  const management = useSession(agentManagementSupported)
  const members = useSession((s) => handedOutKey(s.conversations))
  const [work, setWork] = useState<AgentWork | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const canManage = online && canOperate() && management
  const load = useCallback(async () => {
    setWork(await agentWork(id))
  }, [id])
  // Read again as tasks change, as the computer's page does.
  useEffect(() => {
    if (!online) return
    const timer = setTimeout(() => void load(), 300)
    return () => clearTimeout(timer)
  }, [online, load, tasks, members])
  if (!profile) return <Screen title={t('agents')} onBack={() => pop()}><EmptyState icon={Bot} title={t('noSavedAgents')} /></Screen>
  const home = homeOf(profile, conversations)
  const groups = work ? workGroups(work) : null
  const time = (at: number) => <Text style={[type.caption, { color: theme.text3 }]}>{ago(at)}</Text>
  const archive = async (archived: boolean) => {
    if (busy) return
    if (!archived) {
      const confirmed = await askConfirm({
        title: t('agentArchiveConfirmTitle'),
        message: t('agentArchiveConfirm', { name: profile.name }),
        confirm: t('agentArchive')
      })
      if (!confirmed) return
    }
    setBusy(true)
    await archiveAgentProfile(profile.id, archived)
    setBusy(false)
  }
  const remove = async () => {
    if (busy) return
    setBusy(true)
    const blockers = await agentProfileDeletionBlockers(profile.id)
    if (!blockers) {
      setBusy(false)
      return
    }
    if (blockers.length > 0) {
      setBusy(false)
      Alert.alert(t('agentDeleteBlockedTitle'), t('agentDeleteBlocked', { name: profile.name, list: blockers.map((blocker) => `· ${blocker.name}`).join('\n') }))
      return
    }
    const confirmed = await askConfirm({
      title: t('agentDeleteConfirmTitle'),
      message: t('agentDeleteConfirm', { name: profile.name }),
      confirm: t('agentDelete'),
      danger: true
    })
    if (!confirmed) {
      setBusy(false)
      return
    }
    const remaining = await deleteAgentProfile(profile.id)
    setBusy(false)
    if (remaining?.length === 0) return void pop()
    if (remaining?.length) Alert.alert(t('agentDeleteBlockedTitle'), t('agentDeleteBlocked', { name: profile.name, list: remaining.map((blocker) => `· ${blocker.name}`).join('\n') }))
  }
  return (
    <Screen title={profile.name} subtitle={profile.archivedAt !== null ? `${agentName(profile.agent)} · ${t('agentArchivedLabel')}` : agentName(profile.agent)}
      onBack={() => pop()} onRefresh={online ? async () => { await refresh(); await load() } : undefined}
      actions={canManage ? <IconButton icon={Pencil} label={t('agentEdit')} onPress={() => push({ name: 'agentForm', id: profile.id })} /> : null}>
      <ListGroup title={t('agentConfiguration')}>
        <ListRow title={t('agentEngine')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{agentName(profile.agent)}</Text>} chevron={false} />
        <ListRow title={t('agentCapability')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{profile.capability === 'develop' ? t('agentDevelop') : t('agentReadOnly')}</Text>} chevron={false} />
        {profile.capability === 'develop' || profile.permissions?.mode || profile.delegationMode
          ? <ListRow title={t('agentMode')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{modeLabel(profile)}</Text>} chevron={false} />
          : null}
        {profile.model ? <ListRow title={t('model')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{profile.model}</Text>} chevron={false} /> : null}
      </ListGroup>
      <ListGroup title={t('agentHome')}>
        {home ? <ListRow leading={<AgentAvatar agent={home.agent} status={statusOf(home)} />} title={home.title || profile.name}
          subtitle={home.chat?.doing?.title ?? null} subtitleTone="running" onPress={() => push({ name: 'chat', id: home.id })} />
          : profile.homeConversationId && canOperate() && online ? <ListRow leading={<AgentAvatar agent={profile.agent} />} title={profile.name} onPress={() => void openAgentHome(profile.id)} />
          : <ListRow leading={<MessageSquare size={20} color={theme.textMuted} />} title={t('agentHomeMissing')} />}
      </ListGroup>
      {work === null ? <Muted>{t('agentWorkUnavailable')}</Muted> : !groups || !work ? null : workEmpty(work) ? <Muted>{t('agentWorkEmpty')}</Muted> : <>
        {groups.open.length > 0 ? <ListGroup title={`${t('workTasks')} · ${groups.open.length}`}>
          {groups.open.map((task) => <ListRow key={task.id} title={task.title} subtitle={task.awaitingInput ? t('workAwaiting') : strings.status[task.status]}
            subtitleTone={task.awaitingInput || task.status === 'review' ? 'waiting' : task.status === 'running' ? 'running' : 'muted'}
            trailing={time(task.updatedAt)} onPress={() => push({ name: 'task', id: task.id })} />)}
        </ListGroup> : null}
        {groups.threads.length > 0 ? <ListGroup title={`${t('workThreads')} · ${groups.threads.length}`}>
          {groups.threads.map((thread) => <ListRow key={thread.conversationId} title={thread.title} subtitle={`${thread.asker} · ${thread.place}`}
            subtitleTone={thread.awaiting ? 'waiting' : thread.working ? 'running' : 'muted'} trailing={time(thread.updatedAt)}
            onPress={conversations[thread.conversationId] ? () => push({ name: 'chat', id: thread.conversationId }) : undefined} />)}
        </ListGroup> : null}
        {groups.calls.length > 0 ? <ListGroup title={`${t('workCalls')} · ${groups.calls.length}`}>
          {groups.calls.map((call) => <ListRow key={call.id} title={call.instruction}
            subtitle={[call.parentTitle ? t('workAskedBy', { title: call.parentTitle }) : null, delegationState(call.state)].filter(Boolean).join(' · ')}
            subtitleTone={call.state === 'awaiting' ? 'waiting' : 'muted'} trailing={time(call.updatedAt)}
            onPress={online ? () => void openAgentCall({ conversationId: call.conversationId }) : undefined} />)}
        </ListGroup> : null}
        {groups.handedOut.length > 0 ? <ListGroup title={`${t('workHandedOut')} · ${groups.handedOut.length}`}>
          {groups.handedOut.map((item) => {
            const target = handedOutTarget(item, conversations)
            return <ListRow key={`${item.kind}:${item.id}`} title={item.title} subtitle={`${workHandedOutText(item.waits)} · ${t('workHandedOutTo', { name: item.name, title: item.parentTitle })}`}
              subtitleLines={2} subtitleTone={workHandedOutWaits(item) ? 'waiting' : item.waits === 'running' ? 'running' : 'muted'} trailing={time(item.updatedAt)}
              onPress={!target ? undefined : target.kind === 'task' ? () => push({ name: 'task', id: target.id })
                : target.kind === 'chat' ? () => push({ name: 'chat', id: target.id }) : online ? () => void openAgentCall({ conversationId: target.id }) : undefined} />
          })}
        </ListGroup> : null}
        {groups.runs.length > 0 ? <ListGroup title={`${t('workRuns')} · ${groups.runs.length}`}>
          {groups.runs.map((run) => {
            const chat = run.conversationId && conversations[run.conversationId] ? run.conversationId : null
            return <ListRow key={run.id} title={run.title} subtitle={workRunText(run)} subtitleTone={workRunWaits(run) ? 'waiting' : 'muted'} trailing={time(run.at)}
              onPress={chat ? () => push({ name: 'chat', id: chat }) : undefined} />
          })}
        </ListGroup> : null}
        {groups.done.length > 0 ? <ListGroup title={`${t('workDone')} · ${groups.done.length}`}>
          {groups.done.slice(0, 5).map((task) => <ListRow key={task.id} title={task.title} subtitle={strings.status[task.status]} trailing={time(task.updatedAt)} onPress={() => push({ name: 'task', id: task.id })} />)}
        </ListGroup> : null}
      </>}
      {canManage ? <ListGroup title={t('agentManage')}>
        {profile.archivedAt === null
          ? <ListRow leading={<Archive size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('agentArchive')} subtitle={t('agentArchiveHint')} onPress={busy ? undefined : () => void archive(true)} />
          : <>
            <ListRow leading={<RotateCcw size={20} color={theme.accent} strokeWidth={1.8} />} title={t('agentRestore')} onPress={busy ? undefined : () => void archive(false)} />
            <ListRow leading={<Trash2 size={20} color={theme.danger} strokeWidth={1.8} />} title={t('agentDelete')} subtitle={t('agentDeleteHint')} onPress={busy ? undefined : () => void remove()} />
          </>}
      </ListGroup> : null}
    </Screen>
  )
}

function modeLabel(profile: { agent: AgentKind; permissions?: { mode?: string } | null; delegationMode?: string | null }): string {
  const mode = profile.permissions?.mode ?? profile.delegationMode ?? null
  return mode ? modeName(profile.agent, mode) : t('agentModeCaller')
}

function delegationState(state: string): string {
  const words: Record<string, string> = strings.delegationProgress
  return words[state] ?? state
}
