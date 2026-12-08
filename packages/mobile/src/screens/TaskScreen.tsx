import { StyleSheet, Text, View } from 'react-native'
import { GitBranch, ListTodo, Pencil } from 'lucide-react-native'
import type { Task, TaskStatus } from '@antumi/protocol'
import { Markdown } from '../components/markdown'
import { TaskActions } from '../components/task-actions'
import { TaskChanges } from '../components/task-changes'
import { Card, EmptyState, IconButton, ListGroup, ListRow, Muted, Screen, StatusPill } from '../components/ui'
import { clock, strings, t } from '../i18n'
import { effortName, folderName, globalPermissionModeName, taskWhere } from '../labels'
import { pop, push } from '../navigation'
import { supportsTaskManagement, useSession } from '../session'
import { taskDependentsOf } from '../task-list'
import { dependenciesOf } from '../task-start'
import { space, type, useTheme } from '../theme'

const TONE: Record<TaskStatus, 'waiting' | 'running' | 'success' | 'neutral'> = { pending: 'neutral', running: 'running', review: 'waiting', done: 'success', abandoned: 'neutral' }

function LinkedTasks({ title, items }: { title: string; items: readonly Task[] }) {
  if (!items.length) return null
  return <ListGroup title={title}>
    {items.map((task) => <ListRow key={task.id} title={task.title} subtitle={strings.status[task.status]}
      subtitleTone={task.status === 'review' ? 'waiting' : task.status === 'running' ? 'running' : 'muted'}
      onPress={() => push({ name: 'task', id: task.id })} />)}
  </ListGroup>
}

export function TaskScreen({ id }: { id: string }) {
  const theme = useTheme()
  const task = useSession((s) => s.tasks[id])
  const tasks = useSession((s) => s.tasks)
  const agents = useSession((s) => s.agents)
  const providers = useSession((s) => s.providers)
  const operates = useSession((s) => s.status === 'online' && s.welcome?.access === 'operate')
  const enhanced = useSession(supportsTaskManagement)
  if (!task) return <Screen title={t('task')} onBack={pop}><EmptyState icon={ListTodo} title={t('taskGone')} /></Screen>
  const launch = task.launch
  const profile = agents?.find((each) => each.id === task.profileId)
  const providerId = launch.modelProvider ?? profile?.modelProvider
  const provider = providers.find((each) => each.id === providerId)?.name ?? providerId
  const options = [launch.permissionMode ? globalPermissionModeName(launch.permissionMode) : profile ? t('taskUsesSavedOptions') : null,
    launch.model ?? profile?.model, launch.effort ? effortName(launch.effort) : null, provider].filter(Boolean).join(' · ')
  return <Screen title={t('task')} onBack={pop}
    actions={operates && enhanced ? <IconButton icon={Pencil} label={t('editTask')} onPress={() => push({ name: 'editTask', id })} /> : null}>
    <View style={styles.head}>
      <Text style={[type.largeTitle, { color: theme.text }]}>{task.title}</Text>
      <View style={styles.meta}>
        <StatusPill label={strings.status[task.status]} tone={TONE[task.status]} />
        {task.awaitingInput ? <StatusPill label={t('waitingShort')} tone="waiting" /> : null}
        <Text style={[type.secondary, styles.where, { color: theme.textMuted }]} numberOfLines={2}>{taskWhere(task, agents)}</Text>
      </View>
    </View>
    {task.details.trim() ? <Card><Markdown text={task.details} /></Card> : null}
    {task.abandonReason ? <Muted>{t('attemptReason', { reason: task.abandonReason })}</Muted> : null}
    <TaskActions task={task} onDeleted={pop} />
    {options || task.autoRun ? <ListGroup title={t('taskLaunch')}>
      {options ? <ListRow title={t('options')} subtitle={options} subtitleLines={3} /> : null}
      {task.autoRun ? <ListRow title={t('autoRun')} subtitle={t('autoRunHint')} /> : null}
    </ListGroup> : null}
    {task.repos.length ? <ListGroup title={t('projects')}>
      {task.repos.map((repo, index) => <ListRow key={repo.path} leading={<GitBranch size={18} color={theme.textMuted} />}
        title={folderName(repo.path)} subtitle={[index === 0 ? t('primaryProject') : repo.reference ? t('delegationReadOnly') : null, repo.branch, repo.start?.ref].filter(Boolean).join(' · ')} />)}
    </ListGroup> : null}
    <LinkedTasks title={t('dependencies')} items={dependenciesOf(task, tasks)} />
    <LinkedTasks title={t('dependents')} items={taskDependentsOf(id, Object.values(tasks))} />
    {enhanced && task.repos.some((repo) => repo.worktreePath !== null) ? <TaskChanges key={id} id={id} /> : null}
    {task.attempts.length ? <ListGroup title={t('taskAttempts')}>
      {task.attempts.map((attempt, index) => <ListRow key={index} title={attempt.reason || clock(attempt.at)}
        subtitle={attempt.branches.map((each) => `${folderName(each.path)}: ${each.branch}`).join(' · ') || null} subtitleLines={3} />)}
    </ListGroup> : null}
  </Screen>
}

const styles = StyleSheet.create({
  head: { gap: space.md, paddingHorizontal: space.xs },
  meta: { flexDirection: 'row', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
  where: { flexShrink: 1 }
})
