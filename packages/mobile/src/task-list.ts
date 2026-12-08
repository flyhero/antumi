import { agentDescriptor, type AgentProfile, type Task, type TaskStatus } from '@antumi/protocol'
import { folderName } from './labels'

// The task board as the phone searches, filters and sorts it: pure rules, so a list that looks a
// way is the same list on every screen, and the computer's task names still say who does it.

export type TaskStatusFilter = 'all' | TaskStatus
export type TaskSort = 'updated' | 'created' | 'title'
export type TaskListFilters = { status: TaskStatusFilter; project: string | null; assignee: string | null; sort: TaskSort }
export type TaskAssignee = { value: string; label: string }

export const ALL_TASK_FILTERS: TaskListFilters = { status: 'all', project: null, assignee: null, sort: 'updated' }

type TaskSubject = Pick<Task, 'profileId' | 'squadId' | 'agent'>

// A saved agent, an external agent, or a team: what the board groups by.
export function taskAssigneeKey(task: TaskSubject): string | null {
  if (task.profileId) return `profile:${task.profileId}`
  if (task.squadId) return 'squad'
  return task.agent ? `agent:${task.agent}` : null
}

export function taskAssigneeName(task: TaskSubject, agents: readonly AgentProfile[] | null, locale: 'zh' | 'en'): string | null {
  const agent = task.agent ? agentDescriptor(task.agent, locale === 'zh' ? 'zh-CN' : 'en').label : null
  if (task.profileId) return agents?.find((profile) => profile.id === task.profileId)?.name ?? agent
  if (task.squadId) return locale === 'zh' ? '团队' : 'Team'
  return agent
}

function searchable(task: Task, agents: readonly AgentProfile[] | null, locale: 'zh' | 'en'): string {
  return [
    task.title, task.details, task.id.slice(0, 8),
    ...task.repos.flatMap((repo) => [repo.path, folderName(repo.path)]),
    taskAssigneeName(task, agents, locale),
    task.agent ? agentDescriptor(task.agent, locale === 'zh' ? 'zh-CN' : 'en').label : null
  ].filter(Boolean).join('\n').toLowerCase()
}

export function filterAndSortTasks(tasks: readonly Task[], agents: readonly AgentProfile[] | null, query: string, filters: TaskListFilters, locale: 'zh' | 'en'): Task[] {
  const needle = query.trim().toLowerCase()
  return tasks.filter((task) => {
    if (filters.status !== 'all' && task.status !== filters.status) return false
    if (filters.project && !task.repos.some((repo) => repo.path === filters.project)) return false
    if (filters.assignee && taskAssigneeKey(task) !== filters.assignee) return false
    return needle.length === 0 || searchable(task, agents, locale).includes(needle)
  }).sort((a, b) => {
    if (filters.sort === 'title') return a.title.localeCompare(b.title, locale === 'zh' ? 'zh-CN' : 'en')
    if (filters.sort === 'created') return b.createdAt - a.createdAt
    return b.updatedAt - a.updatedAt
  })
}

// The projects and assignees the tasks at hand name, for offering as filters.
export function taskFilterOptions(tasks: readonly Task[], agents: readonly AgentProfile[] | null, locale: 'zh' | 'en'): { projects: string[]; assignees: TaskAssignee[] } {
  const projects = [...new Set(tasks.flatMap((task) => task.repos.map((repo) => repo.path)))].sort()
  const assignees = new Map<string, string>()
  for (const task of tasks) {
    const key = taskAssigneeKey(task)
    const label = taskAssigneeName(task, agents, locale)
    if (key && label) assignees.set(key, label)
  }
  return { projects, assignees: [...assignees].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label, locale === 'zh' ? 'zh-CN' : 'en')) }
}

export function taskDependentsOf(taskId: string, tasks: readonly Task[]): Task[] {
  return tasks.filter((task) => task.dependsOn.includes(taskId)).sort((a, b) => b.updatedAt - a.updatedAt)
}

// The task a redo from before redoing kept the task handed its place to, which keeps the old one from reopening.
export function taskRedoneAs(taskId: string, tasks: readonly Task[]): Task | null {
  return tasks.find((task) => task.derivedFrom === taskId) ?? null
}
