import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import { randomUUID } from 'expo-crypto'
import { Send } from 'lucide-react-native'
import {
  MAX_TASK_REPOS, agentDescriptor, canDelegate, callerFenced, callerReadOnly, type Conversation, type DelegationMode, type DelegationTarget, type SquadCallTarget
} from '@antumi/protocol'
import { ChoiceList } from '../components/sheet'
import { Button, ListRow, Muted, Screen, confirmTap } from '../components/ui'
import { extraModes, gitProjectPaths, retryableDispatch, targetCanReceiveTask, writableProjects } from '../delegation-draft'
import { strings, t } from '../i18n'
import { folderName, globalPermissionModeName } from '../labels'
import { pop, useNavigation } from '../navigation'
import {
  delegationTargets, dispatchAgentCall, dispatchSquadCall, dispatchTaskCall, isGitProject, supportsDelegationControl,
  supportsSquadCalls, supportsTaskCalls, teamTargets, useSession
} from '../session'
import { radius, space, type, useTheme } from '../theme'

type Tab = 'agent' | 'task' | 'team'
const TAB_LABEL = { agent: 'delegationMembers', task: 'delegationTasks', team: 'delegationTeams' } as const
const TABS = ['agent', 'task', 'team'] as const
const targetId = (target: DelegationTarget) => target.profileId ?? target.agent

export function DispatchDelegationScreen({ id, tab = 'agent' }: { id: string; tab?: Tab }) {
  const conversation = useSession((s) => s.conversations[id])
  const task = useSession((s) => conversation?.taskId ? s.tasks[conversation.taskId] : undefined)
  const profile = useSession((s) => conversation?.profile ? s.agents?.find((each) => each.id === conversation.profile?.id) : undefined)
  const control = useSession(supportsDelegationControl)
  return <Screen title={t('dispatchDelegation')} subtitle={conversation?.title} onBack={pop}>
    {control && conversation && canDelegate(conversation, Boolean(task?.squadId), profile ?? conversation.profile ?? null)
      ? <DispatchForm key={id} conversation={conversation} initial={tab} /> : <Muted>{t('delegationCannotDispatch')}</Muted>}
  </Screen>
}

function DispatchForm({ conversation, initial }: { conversation: Conversation; initial: Tab }) {
  const theme = useTheme()
  const { id } = conversation
  const welcome = useSession((s) => s.welcome)
  const online = useSession((s) => s.status === 'online' && s.welcome?.access === 'operate')
  const tasks = useSession(supportsTaskCalls)
  const teams = useSession(supportsSquadCalls)
  const reads = callerReadOnly(conversation)
  const tabs = TABS.filter((each) => each === 'agent' || (each === 'task' ? tasks : teams))
  const [pickedTab, setTab] = useState<Tab>(initial)
  const tab = tabs.includes(pickedTab) ? pickedTab : 'agent'
  const [targets, setTargets] = useState<DelegationTarget[] | null | undefined>(undefined)
  const [teamOptions, setTeams] = useState<SquadCallTarget[] | null | undefined>(undefined)
  const [retry, setRetry] = useState(0)
  const [pickedMember, setMember] = useState<string | null>(null)
  const [pickedAgent, setAgent] = useState<string | null>(null)
  const [pickedTeam, setTeam] = useState<string | null>(null)
  const [instruction, setInstruction] = useState('')
  const [teamInstruction, setTeamInstruction] = useState('')
  const [title, setTitle] = useState('')
  const [brief, setBrief] = useState('')
  const [chosenProjects, setProjects] = useState<string[] | null>(null)
  const [plan, setPlan] = useState(false)
  const [develop, setDevelop] = useState(false)
  const [workspace, setWorkspace] = useState<'shared' | 'worktree'>('shared')
  const [mode, setMode] = useState<DelegationMode | null>(null)
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const [withRef] = useState(() => retryableDispatch(randomUUID))
  useEffect(() => {
    if (!online) return
    let live = true
    setTargets(undefined)
    setTeams(undefined)
    void delegationTargets(id).then((found) => { if (live) setTargets(found) })
    if (teams && !reads) void teamTargets(id).then((found) => { if (live) setTeams(found) })
    return () => { live = false }
  }, [id, online, welcome, teams, reads, retry])

  const projectKey = writableProjects(conversation).join('\0')
  const [git, setGit] = useState<{ key: string; paths: string[] } | null>(null)
  useEffect(() => {
    if (!online || reads || !projectKey) return
    let live = true
    const paths = projectKey.split('\0')
    void Promise.all(paths.map(isGitProject)).then((valid) => {
      if (live) setGit({ key: projectKey, paths: gitProjectPaths(paths, valid) })
    })
    return () => { live = false }
  }, [online, reads, welcome, projectKey, retry])
  const gitPaths = git?.key === projectKey ? git.paths : []
  const projects = chosenProjects?.filter((path) => gitPaths.includes(path)) ?? gitPaths.slice(0, 1)
  const memberOptions = (targets ?? []).filter((target) => !callerFenced(conversation) || target.readOnly)
  const agentOptions = (targets ?? []).filter(targetCanReceiveTask)
  const member = memberOptions.find((each) => targetId(each) === pickedMember)
  const agent = agentOptions.find((each) => targetId(each) === pickedAgent)
  const team = teamOptions?.find((each) => each.squad.id === pickedTeam && !each.reason)
  const edits = !reads && (member?.capability === 'develop' || (member?.profileId === null && develop))
  const ownTree = edits && gitPaths.length === 1 && projectKey === gitPaths[0] && welcome?.features.includes('delegation-worktree')
  const canPlan = agent && Boolean(agentDescriptor(agent.agent).modes.plan)
  const modeChoices = extraModes(conversation.chatOptions?.permissionMode)
  const permissionMode = mode && modeChoices.includes(mode) ? mode : undefined
  const ready = online && (tab === 'agent' ? Boolean(instruction.trim() && member && member.quota.state !== 'exhausted')
    : !reads && (tab === 'task' ? Boolean(agent && agent.quota.state !== 'exhausted' && title.trim() && brief.trim() && projects.length)
      : Boolean(team && teamInstruction.trim())))
  const dispatch = async () => {
    if (!ready || sending.current) return
    sending.current = true
    const route = useNavigation.getState().stack.at(-1)
    confirmTap()
    setBusy(true)
    const target = (each: DelegationTarget) => each.profileId ? { profileId: each.profileId } : { agent: each.agent }
    try {
      const done = tab === 'agent' && member
        ? await dispatchAgentCall(id, withRef(tab, { ...target(member), instruction: instruction.trim(), permissionMode,
          ...(member.profileId === null ? { capability: edits ? 'develop' as const : 'readOnly' as const } : {}),
          workspace: ownTree ? workspace : 'shared' }))
        : tab === 'task' && agent
          ? await dispatchTaskCall(id, withRef(tab, { ...target(agent), title: title.trim(), brief: brief.trim(), projects, plan: Boolean(canPlan && plan), permissionMode }))
          : team ? await dispatchSquadCall(id, withRef(tab, { squadId: team.squad.id, instruction: teamInstruction.trim(), permissionMode })) : null
      if (done && useNavigation.getState().stack.at(-1) === route) pop()
    } finally { setBusy(false); sending.current = false }
  }
  const field = (key: 'delegationInstructionPlaceholder' | 'delegationTaskTitle' | 'delegationTaskBriefPlaceholder', value: string, update: (value: string) => void, single = false) =>
    <TextInput value={value} onChangeText={update} editable={!busy} maxLength={single ? 200 : 20000} multiline={!single}
      accessibilityLabel={t(key)} placeholder={t(key)} placeholderTextColor={theme.text3}
      style={[type.body, single ? styles.title : styles.input, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.borderStrong }]} />
  const options = tab === 'team' ? teamOptions : targets
  const showFields = online && (tab === 'agent' || !reads) && Boolean(options?.length)
  const picks = (choices: DelegationTarget[]) => choices.map((each) => ({ value: targetId(each), label: each.name,
    detail: [each.description, each.capability ? t(each.capability === 'develop' ? 'delegationDevelop' : 'delegationReadOnly') : null, strings.delegationQuota[each.quota.state]].filter(Boolean).join(' · '),
    disabled: busy || each.quota.state === 'exhausted' }))
  return <>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabs}>
      {tabs.map((each) => <Pressable key={each} accessibilityRole="tab" accessibilityLabel={t(TAB_LABEL[each])} accessibilityState={{ selected: tab === each, disabled: busy }} disabled={busy}
        onPress={() => setTab(each)} style={[styles.tab, { backgroundColor: tab === each ? theme.accentSoft : theme.raised }]}>
        <Text style={[type.caption, { color: tab === each ? theme.accent : theme.textMuted }]}>{t(TAB_LABEL[each])}</Text>
      </Pressable>)}
    </ScrollView>
    {tab !== 'agent' && reads ? <Muted>{t('delegationReadOnlyCaller')}</Muted> : !online ? null
      : options === undefined ? <Muted>{t('loadingDelegations')}</Muted>
      : options === null ? <Button label={t('retry')} onPress={() => setRetry((each) => each + 1)} />
      : options.length === 0 ? <Muted>{t(tab === 'team' ? 'delegationNoTeams' : 'delegationNoTargets')}</Muted> : null}
    {showFields ? <>
      {tab === 'agent' ? <>
        <ChoiceList title={t('assignee')} choices={picks(memberOptions)} current={pickedMember} onPick={(value) => { setMember(value); setWorkspace('shared'); setDevelop(false) }} detailLines={2} />
        {memberOptions.length === 0 ? <Muted>{t('delegationNoTargets')}</Muted> : null}
        {member?.profileId === null && !reads ? <ListRow title={t('delegationDevelop')} trailing={<Switch accessibilityLabel={t('delegationDevelop')} value={develop} disabled={busy}
          onValueChange={setDevelop} trackColor={{ true: theme.accent, false: theme.sunken }} />} /> : null}
        {field('delegationInstructionPlaceholder', instruction, setInstruction)}
        {ownTree ? <ChoiceList title={t('delegationWorkspace')} choices={[
          { value: 'shared', label: t('delegationShared'), disabled: busy }, { value: 'worktree', label: t('delegationWorktree'), disabled: busy }
        ]} current={workspace} onPick={(value) => setWorkspace(value === 'worktree' ? 'worktree' : 'shared')} /> : null}
      </> : tab === 'task' ? <>
        <ChoiceList title={t('assignee')} choices={picks(agentOptions)} current={pickedAgent} onPick={setAgent} detailLines={2} />
        {agentOptions.length === 0 ? <Muted>{t('delegationNoTargets')}</Muted> : null}
        {field('delegationTaskTitle', title, setTitle, true)}
        {field('delegationTaskBriefPlaceholder', brief, setBrief)}
        <ChoiceList title={t('projects')} choices={gitPaths.map((path) => ({ value: path, label: folderName(path), detail: path,
          disabled: busy || (projects.length >= MAX_TASK_REPOS && !projects.includes(path)) }))} current={projects}
          onPick={(path) => setProjects(projects.includes(path) ? projects.filter((each) => each !== path) : [...projects, path])} />
        {!gitPaths.length ? <Muted>{t(projectKey && git?.key !== projectKey ? 'delegationCheckingProjects' : 'delegationNeedsGit')}</Muted> : null}
        {canPlan ? <ListRow title={t('delegationPlanFirst')} subtitle={t('delegationPlanFirstHint')}
          trailing={<Switch accessibilityLabel={t('delegationPlanFirst')} value={plan} disabled={busy} onValueChange={setPlan} trackColor={{ true: theme.accent, false: theme.sunken }} />} /> : null}
      </> : <>
        <ChoiceList title={t('team')} choices={(teamOptions ?? []).map((each) => ({ value: each.squad.id, label: each.squad.name,
          detail: each.reason ?? each.squad.members.map((member) => member.name).join(' · '), disabled: busy || Boolean(each.reason) }))}
          current={pickedTeam} onPick={setTeam} detailLines={3} />
        {field('delegationInstructionPlaceholder', teamInstruction, setTeamInstruction)}
      </>}
      {!callerFenced(conversation) && modeChoices.length > 0 ? <ChoiceList title={t('permissionMode')} choices={[
        { value: '', label: t('delegationInheritMode'), disabled: busy }, ...modeChoices.map((value) => ({ value, label: globalPermissionModeName(value), disabled: busy }))
      ]} current={permissionMode ?? ''} onPick={(value) => setMode(modeChoices.find((each) => each === value) ?? null)} /> : null}
      <Button label={t('delegationSubmit')} kind="primary" icon={Send} wide busy={busy} disabled={!ready} onPress={() => void dispatch()} />
    </> : null}
  </>
}

const styles = StyleSheet.create({
  tabs: { flexDirection: 'row', gap: space.sm },
  tab: { borderRadius: radius.pill, paddingHorizontal: space.md, paddingVertical: space.sm },
  input: { minHeight: 96, textAlignVertical: 'top', borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.md },
  title: { minHeight: 48, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm }
})
