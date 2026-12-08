import { useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { CircleCheck, CircleDashed, CircleDot, CircleSlash, Eye, ListTodo, Plus, Search, SlidersHorizontal, X } from 'lucide-react-native'
import { TASK_STATUSES, type Task, type TaskStatus } from '@antumi/protocol'
import { ConversationSwipe } from '../components/conversation-swipe'
import { ChoiceList, Sheet } from '../components/sheet'
import { TaskActions } from '../components/task-actions'
import { Button, EmptyState, FloatingButton, IconButton, ListGroup, ListRow, Screen, tap } from '../components/ui'
import { ago, locale, strings, t } from '../i18n'
import { folderName, taskWhere } from '../labels'
import { pop, push } from '../navigation'
import { refresh, setTaskList, useSession } from '../session'
import { ALL_TASK_FILTERS, filterAndSortTasks, taskFilterOptions, type TaskListFilters } from '../task-list'
import { radius, space, type, useTheme } from '../theme'

const ICON = { pending: CircleDashed, running: CircleDot, review: Eye, done: CircleCheck, abandoned: CircleSlash }
const SORT = ['updated', 'created', 'title'] as const
const SORT_LABEL = { updated: 'sortUpdated', created: 'sortCreated', title: 'sortTitle' } as const
const PAGE = 60

function StatusIcon({ status }: { status: TaskStatus }) {
  const theme = useTheme()
  const Icon = ICON[status]
  const [color, background] = status === 'running' ? [theme.running, theme.runningSoft]
    : status === 'review' ? [theme.waiting, theme.waitingSoft]
    : [status === 'done' ? theme.success : theme.textMuted, theme.raised]
  return <View style={[styles.icon, { backgroundColor: background }]}><Icon size={18} color={color} strokeWidth={1.9} /></View>
}

export function TasksScreen() {
  const theme = useTheme()
  const tasks = useSession((s) => s.tasks)
  const agents = useSession((s) => s.agents)
  const online = useSession((s) => s.status === 'online')
  const operates = useSession((s) => s.welcome?.access === 'operate') && online
  const filters = useSession((s) => s.settings.taskLists?.[s.current ?? ''] ?? ALL_TASK_FILTERS)
  const [query, setQuery] = useState('')
  const [searchFocused, setSearchFocused] = useState(false)
  const [filtering, setFiltering] = useState(false)
  const [acting, setActing] = useState<string | null>(null)
  const [limit, setLimit] = useState(PAGE)
  const all = useMemo(() => Object.values(tasks), [tasks])
  const options = useMemo(() => taskFilterOptions(all, agents, locale), [all, agents])
  const matching = useMemo(() => filterAndSortTasks(all, agents, query, { ...filters, status: 'all' }, locale), [all, agents, filters, query])
  const shown = filters.status === 'all' ? matching : matching.filter((task) => task.status === filters.status)
  const counts = useMemo(() => {
    const count = { pending: 0, running: 0, review: 0, done: 0, abandoned: 0 }
    for (const task of matching) count[task.status]++
    return count
  }, [matching])
  const active = Boolean(filters.project || filters.assignee || filters.status !== 'all' || filters.sort !== 'updated')
  const set = (change: Partial<TaskListFilters>) => { setLimit(PAGE); void setTaskList(change) }
  const search = (text: string) => { setQuery(text); setLimit(PAGE) }
  const row = (task: Task) => {
    const waiting = task.awaitingInput ? t('waitingShort') : task.status === 'pending' && task.dependsOn.some((id) => tasks[id]?.status !== 'done') ? t('taskWaitingDependencies')
      : task.autoRun ? t('autoRun') : null
    const quick = operates ? () => setActing(task.id) : undefined
    return <ConversationSwipe key={task.id} onActions={quick}>
      <ListRow leading={<StatusIcon status={task.status} />} title={task.title} subtitle={[taskWhere(task, agents), waiting].filter(Boolean).join(' · ')} subtitleLines={2}
        subtitleTone={waiting ? 'waiting' : 'muted'} trailing={<Text style={[type.caption, { color: theme.text3 }]}>{ago(task.updatedAt)}</Text>}
        onPress={() => push({ name: 'task', id: task.id })} onLongPress={quick} />
    </ConversationSwipe>
  }
  const statuses = ['all', ...TASK_STATUSES] as const
  const statusLabel = (status: TaskListFilters['status']) => status === 'all' ? t('allTasks') : strings.status[status]
  const actingTask = acting ? tasks[acting] : undefined
  return <Screen large title={t('tasks')} onBack={pop} onRefresh={online ? refresh : undefined}
    actions={<IconButton icon={SlidersHorizontal} label={t('filters')} tone={active ? 'accent' : 'plain'} onPress={() => setFiltering(true)} />}
    floating={operates ? <FloatingButton icon={Plus} label={t('newTask')} onPress={() => push({ name: 'newTask' })} /> : undefined}>
    <View style={[styles.search, { backgroundColor: theme.surface, borderColor: searchFocused ? theme.accent : theme.borderStrong }]}>
      <Search size={18} color={theme.text3} />
      <TextInput accessibilityLabel={t('searchTasks')} placeholder={t('tasksSearchPlaceholder')} placeholderTextColor={theme.text3}
        selectionColor={theme.accent} maxLength={200} value={query} onChangeText={search} onFocus={() => setSearchFocused(true)} onBlur={() => setSearchFocused(false)}
        autoCapitalize="none" autoCorrect={false} returnKeyType="search" style={[type.body, styles.searchInput, { color: theme.text }]} />
      {query ? <Pressable accessibilityRole="button" accessibilityLabel={t('clearSearch')} hitSlop={8} onPress={() => search('')} style={styles.clearSearch}>
        <X size={18} color={theme.textMuted} />
      </Pressable> : null}
    </View>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.statusScroll} contentContainerStyle={styles.statuses}>
      {statuses.map((status) => {
        const selected = filters.status === status
        return <Pressable key={status} accessibilityRole="tab" accessibilityState={{ selected }} onPress={() => { tap(); set({ status }) }}
          style={[styles.statusChip, { backgroundColor: selected ? theme.accentSoft : theme.raised }]}>
          <Text style={[type.caption, styles.statusText, { color: selected ? theme.accent : theme.textMuted }]}>{statusLabel(status)} · {status === 'all' ? matching.length : counts[status]}</Text>
        </Pressable>
      })}
    </ScrollView>
    {filters.project || filters.assignee ? <Text style={[type.caption, { color: theme.textMuted }]}>{[
      filters.project && folderName(filters.project), filters.assignee && (options.assignees.find((each) => each.value === filters.assignee)?.label ?? t('assigneeFilter'))
    ].filter(Boolean).join(' · ')}</Text> : null}
    {shown.length === 0 ? <EmptyState icon={ListTodo} title={query.trim() || active ? t('noTaskMatches') : t('noTasks')} />
      : filters.status === 'all' && filters.sort === 'updated' && !query.trim() ? TASK_STATUSES.map((status) => {
        const group = shown.slice(0, limit).filter((task) => task.status === status)
        return group.length > 0 ? <ListGroup key={status} title={statusLabel(status)}>{group.map(row)}</ListGroup> : null
      }) : <ListGroup>{shown.slice(0, limit).map(row)}</ListGroup>}
    {shown.length > limit ? <Button label={t('taskMoreRows')} onPress={() => setLimit((each) => each + PAGE)} /> : null}
    {filtering ? <Sheet title={t('filters')} onClose={() => setFiltering(false)}>
      <ChoiceList title={t('projectFilter')} choices={[{ value: '', label: t('noFilterValue') }, ...options.projects.map((path) => ({ value: path, label: folderName(path), detail: path }))]}
        current={filters.project ?? ''} onPick={(project) => set({ project: project || null })} />
      <ChoiceList title={t('assigneeFilter')} choices={[{ value: '', label: t('noFilterValue') }, ...options.assignees]}
        current={filters.assignee ?? ''} onPick={(assignee) => set({ assignee: assignee || null })} />
      <ChoiceList title={t('sortBy')} choices={SORT.map((value) => ({ value, label: t(SORT_LABEL[value]) }))}
        current={filters.sort} onPick={(value) => { const sort = SORT.find((each) => each === value); if (sort) set({ sort }) }} />
      {active ? <Button label={t('clearFilters')} onPress={() => { set(ALL_TASK_FILTERS); setFiltering(false) }} /> : null}
    </Sheet> : null}
    {operates && actingTask ? <Sheet title={actingTask.title} onClose={() => setActing(null)}>
      <TaskActions key={actingTask.id} task={actingTask} dismiss={() => setActing(null)} />
    </Sheet> : null}
  </Screen>
}

const styles = StyleSheet.create({
  icon: { width: 32, height: 32, borderRadius: radius.sm, alignItems: 'center', justifyContent: 'center' },
  search: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.md, borderWidth: 1, borderRadius: radius.md },
  searchInput: { flex: 1, minWidth: 0, minHeight: 44, paddingVertical: space.sm },
  clearSearch: { padding: space.sm },
  statusScroll: { marginHorizontal: -space.lg },
  statuses: { flexDirection: 'row', gap: space.sm, paddingHorizontal: space.lg },
  statusChip: { borderRadius: radius.pill, paddingHorizontal: space.md, paddingVertical: space.sm },
  statusText: { fontWeight: '600' }
})
