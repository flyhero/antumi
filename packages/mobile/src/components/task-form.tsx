import { useMemo, useRef, useState } from 'react'
import { StyleSheet, Switch, TextInput, View } from 'react-native'
import { Folder, UserRound } from 'lucide-react-native'
import {
  MAX_DETAILS_LENGTH, MAX_TASK_REPOS, checkAutoRun, checkChangePrimary, checkDependencies, checkEditProjects, checkTaskProfile,
  type AgentKind, type Task, type TaskProfileBlocker
} from '@antumi/protocol'
import { ProjectsSheet, StartOptionsGroup, useStartChoices, useStartOptions } from './pickers'
import { ChoiceList, Sheet } from './sheet'
import { Button, ListGroup, ListRow, Muted, confirmTap } from './ui'
import { strings, t } from '../i18n'
import { agentName, folderName } from '../labels'
import { pop, push, useNavigation } from '../navigation'
import { createTask, supportsTaskManagement, updateTask, useSession } from '../session'
import { radius, space, type, useTheme } from '../theme'

export function taskProfileBlockerText(blocker: TaskProfileBlocker | null): string | null {
  switch (blocker) {
    case 'profile-archived': return t('taskProfileArchived')
    case 'profile-for-channels': return t('taskProfileForChannels')
    case 'profile-read-only': return t('taskProfileReadOnly')
    case 'profile-coordinator': return t('taskProfileCoordinator')
    case 'profile-not-found': return t('taskProfileNotFound')
    default: return null
  }
}

type Assignment = { kind: 'profile'; id: string } | { kind: 'agent'; agent: AgentKind }
type Fields = { title: string; details: string; repos: string[]; dependsOn: string[]; assignment: Assignment; autoRun: boolean }

// Keep only the edited fields in the draft. A live update on the computer should not be replaced
// by an old copy of a field the phone never touched.
export function TaskForm({ task, profileId }: { task?: Task; profileId?: string }) {
  const theme = useTheme()
  const tasks = useSession((s) => s.tasks)
  const profiles = useSession((s) => s.agents)
  const online = useSession((s) => s.status === 'online' && s.welcome?.access === 'operate')
  const enhanced = useSession(supportsTaskManagement)
  const browse = useSession((s) => s.welcome?.features.includes('mobile-project-folders') ?? false) && enhanced
  const { agents, agent: firstAgent, projects, project, agentsFailed, retryAgents } = useStartChoices()
  const [draft, setDraft] = useState<Partial<Fields>>({})
  const [picking, setPicking] = useState<'assignee' | 'projects' | 'dependencies' | null>(null)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const patch = (change: Partial<Fields>) => setDraft((current) => ({ ...current, ...change }))
  const eligible = useMemo(() => (profiles ?? []).filter((profile) => checkTaskProfile(profile) === null), [profiles])
  const others = useMemo(() => Object.values(tasks).filter((each) => each.id !== task?.id).sort((a, b) => b.updatedAt - a.updatedAt), [tasks, task?.id])

  const title = draft.title ?? task?.title ?? ''
  const details = draft.details ?? task?.details ?? ''
  const repos = draft.repos ?? task?.repos.map((repo) => repo.path) ?? (project ? [project] : [])
  const dependsOn = draft.dependsOn ?? task?.dependsOn ?? []
  const given = task?.profileId ?? (enhanced ? profileId : undefined)
  const assignment = draft.assignment ?? (given ? { kind: 'profile', id: given } : null)
  const chosenProfile = assignment?.kind === 'profile' ? assignment.id : null
  const saved = profiles?.find((profile) => profile.id === chosenProfile)
  const agent = assignment?.kind === 'agent' ? assignment.agent : chosenProfile ? saved?.agent ?? task?.agent ?? null : task ? task.agent : firstAgent
  const lockAssignment = Boolean(task && (task.status !== 'pending' || task.squadId))
  const lockProjects = task && checkEditProjects(task) !== null
  const lockPrimary = task && checkChangePrimary(task) !== null
  const sameAgent = task && task.agent === agent && !task.profileId
  const options = useStartOptions(!task?.squadId && !chosenProfile ? agent : null, {
    ...(sameAgent && task ? { modelProvider: task.launch.modelProvider ?? null, model: task.launch.model, effort: task.launch.effort, mode: task.launch.permissionMode } : {}),
    ...(task?.conversationId ? { lockProvider: true } : {}),
    defaultMode: 'plan'
  })
  const cycle = task && checkDependencies((id) => tasks[id]?.dependsOn ?? [], task.id, dependsOn)
  const canArm = checkAutoRun({ status: task?.status ?? 'pending', repos, dependsOn, agent, squadId: task?.squadId,
    profileId: chosenProfile, conversationId: task?.conversationId ?? null, sourceInvestigationOnly: task?.sourceInvestigationOnly }) === null
  const autoRun = draft.autoRun ?? task?.autoRun ?? false
  const valid = title.trim().length > 0 && !cycle && (task
    ? !draft.assignment || !chosenProfile || Boolean(saved && checkTaskProfile(saved) === null)
    : repos.length > 0 && Boolean(agent) && (!chosenProfile || Boolean(saved && checkTaskProfile(saved) === null)))
  const assignee = chosenProfile ? saved?.name ?? t('taskProfileNotFound') : task?.squadId ? t('team') : agent ? agentName(agent) : t('chooseAssignee')
  const ready = online && valid && (!task || enhanced) && (!options?.loading || (task && !draft.assignment && !options.changed))
  const save = async () => {
    if (!ready || submitting.current) return
    const route = useNavigation.getState().stack.at(-1)
    // A saved agent runs in the mode the user holds it to unless one is picked here; an agent
    // called as it is starts in the mode shown.
    const launch = options ? { ...options.picked, ...(options.changed || !chosenProfile ? { permissionMode: options.mode } : {}) } : undefined
    submitting.current = true
    confirmTap()
    setBusy(true)
    try {
      if (!task) {
        const made = await createTask({ title: title.trim(), details: details.trim(), repos, dependsOn, agent, profileId: chosenProfile, ...launch, autoRun: enhanced && canArm && autoRun })
        if (!made || useNavigation.getState().stack.at(-1) !== route) return
        pop()
        push({ name: 'task', id: made.id })
      } else {
        const update = await updateTask({
          id: task.id,
          ...(draft.title !== undefined ? { title: title.trim() } : {}), ...(draft.details !== undefined ? { details } : {}),
          ...(draft.repos && !lockProjects ? { repos } : {}), ...(draft.dependsOn ? { dependsOn } : {}),
          ...(draft.assignment && !lockAssignment ? (chosenProfile ? { profileId: chosenProfile } : { profileId: null, agent }) : {}),
          ...(options?.changed && !task.squadId ? { launch } : {}),
          ...(draft.autoRun !== undefined && (canArm || !autoRun) ? { autoRun } : {})
        })
        if (update && useNavigation.getState().stack.at(-1) === route) pop()
      }
    } finally { submitting.current = false; setBusy(false) }
  }

  return <>
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <TextInput style={[type.rowTitle, styles.title, { color: theme.text }]} accessibilityLabel={t('taskTitlePlaceholder')}
        placeholder={t('taskTitlePlaceholder')} placeholderTextColor={theme.text3} value={title} onChangeText={(title) => patch({ title })} maxLength={200} />
      <View style={[styles.divider, { backgroundColor: theme.border }]} />
      <TextInput style={[type.body, styles.details, { color: theme.text }]} accessibilityLabel={t('taskDetailsPlaceholder')}
        placeholder={t('taskDetailsPlaceholder')} placeholderTextColor={theme.text3} value={details} onChangeText={(details) => patch({ details })} maxLength={MAX_DETAILS_LENGTH} multiline />
    </View>
    <ListGroup title={t('assignee')}>
      <ListRow accessibilityLabel={t('assignee')} leading={<UserRound size={20} color={theme.textMuted} />} title={assignee}
        subtitle={lockAssignment ? t(task?.squadId ? 'taskTeamFixed' : 'profileLocked') : chosenProfile ? t('taskUsesSavedOptions') : null}
        subtitleLines={2} onPress={!lockAssignment ? () => setPicking('assignee') : undefined} />
    </ListGroup>
    {agentsFailed && !chosenProfile && !lockAssignment ? <Button label={t('retry')} onPress={retryAgents} /> : null}
    {chosenProfile ? <Muted>{t('taskUsesSavedOptions')}</Muted> : null}
    {agent && options ? <StartOptionsGroup agent={agent} options={options} /> : null}
    <ListGroup title={t('project')}>
      <ListRow accessibilityLabel={t('project')} leading={<Folder size={20} color={theme.textMuted} />} title={repos[0] ? folderName(repos[0]) : t('projects')}
        subtitle={lockProjects ? t('taskEditLocked') : repos.length > 1 ? repos.slice(1).map(folderName).join(' · ') : repos[0] ?? null}
        onPress={!lockProjects && projects !== null ? () => setPicking('projects') : undefined} />
    </ListGroup>
    {enhanced ? <ListGroup title={t('dependencies')}>
      <ListRow accessibilityLabel={t('dependencies')} title={dependsOn.length ? dependsOn.map((id) => tasks[id]?.title ?? id.slice(0, 8)).join(' · ') : t('noDependencies')}
        onPress={() => setPicking('dependencies')} />
      {(!task || task.status === 'pending' || autoRun) && !task?.squadId ? <ListRow title={t('autoRun')} subtitle={t('autoRunHint')} subtitleLines={2}
        trailing={<Switch accessibilityLabel={t('autoRun')} value={autoRun} disabled={!canArm && !autoRun}
          onValueChange={(autoRun) => patch({ autoRun })} trackColor={{ true: theme.accent, false: theme.sunken }} />} /> : null}
    </ListGroup> : null}
    {projects?.length === 0 && !repos.length && !browse ? <Muted>{t('noRecentProjects')}</Muted> : null}
    {cycle ? <Muted>{t('taskDependencyCycle')}</Muted> : null}
    <Button label={t(task ? 'saveChanges' : 'createTask')} kind="primary" wide busy={busy} disabled={!ready} onPress={() => void save()} />
    {picking === 'assignee' ? <Sheet title={t('assignee')} onClose={() => setPicking(null)}>
      {enhanced && eligible.length > 0 ? <ChoiceList title={t('savedAgents')} choices={eligible.map((profile) => ({ value: profile.id, label: profile.name, detail: profile.description || agentName(profile.agent) }))}
        current={chosenProfile} onPick={(id) => { patch({ assignment: { kind: 'profile', id } }); setPicking(null) }} /> : null}
      <ChoiceList title={t('externalAgents')} choices={(agents ?? []).map((value) => ({ value, label: agentName(value) }))} current={chosenProfile ? null : agent}
        onPick={(value) => { const kind = agents?.find((each) => each === value); if (kind) patch({ assignment: { kind: 'agent', agent: kind } }); setPicking(null) }} />
      {agents?.length === 0 ? <Muted>{t('noAgents')}</Muted> : null}
    </Sheet> : null}
    {picking === 'projects' && !lockProjects ? <ProjectsSheet projects={projects ?? []} picked={repos} onChange={(repos) => patch({ repos })}
      onClose={() => setPicking(null)} browse={browse} lockPrimary={lockPrimary} limit={MAX_TASK_REPOS} /> : null}
    {picking === 'dependencies' && enhanced ? <Sheet title={t('dependencies')} onClose={() => setPicking(null)}>
      {others.length === 0 ? <Muted>{t('noDependencies')}</Muted> : null}
      <ChoiceList choices={others.map((each) => {
        const selected = dependsOn.includes(each.id)
        const cycle = !selected && task && checkDependencies((id) => tasks[id]?.dependsOn ?? [], task.id, [each.id]) !== null
        return { value: each.id, label: each.title, detail: cycle ? t('taskDependencyCycle') : strings.status[each.status], disabled: Boolean(cycle || (!selected && dependsOn.length >= 50)) }
      })} current={dependsOn} onPick={(id) => {
        const next = dependsOn.includes(id) ? dependsOn.filter((each) => each !== id) : [...dependsOn, id]
        patch({ dependsOn: next, ...(next.length === 0 ? { autoRun: false } : {}) })
      }} />
    </Sheet> : null}
  </>
}

const styles = StyleSheet.create({
  card: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.md, paddingVertical: space.xs },
  title: { paddingHorizontal: space.xs, paddingVertical: space.md },
  divider: { height: StyleSheet.hairlineWidth, marginHorizontal: space.xs },
  details: { minHeight: 96, textAlignVertical: 'top', paddingHorizontal: space.xs, paddingVertical: space.md }
})
