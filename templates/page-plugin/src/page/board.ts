import { pickText } from '@antumi/plugin-sdk/page'
import type { TaskRow } from '../task-row.js'

// The page's logic without the DOM, so it is tested without a browser.
export const FILTERS = ['all', 'pending', 'running', 'review', 'done', 'abandoned'] as const
export type Filter = (typeof FILTERS)[number]

const LABELS: Record<Filter, { 'zh-CN': string; en: string }> = {
  all: { 'zh-CN': '全部', en: 'All' },
  pending: { 'zh-CN': '待开始', en: 'Pending' },
  running: { 'zh-CN': '进行中', en: 'Running' },
  review: { 'zh-CN': '评审', en: 'Review' },
  done: { 'zh-CN': '完成', en: 'Done' },
  abandoned: { 'zh-CN': '已放弃', en: 'Abandoned' }
}

const known = (value: unknown): Filter | undefined => FILTERS.find((filter) => filter === value)

// A status a newer Antumi adds is shown as it is rather than hidden.
export function statusLabel(status: string, locale: string): string {
  const filter = known(status)
  return filter ? pickText(LABELS[filter], locale) : status
}

// What setState kept, from this version of the page or an older one.
export function filterFrom(state: unknown): Filter {
  return typeof state === 'object' && state !== null && 'filter' in state ? known(state.filter) ?? 'all' : 'all'
}

export const visibleRows = (rows: TaskRow[], filter: Filter): TaskRow[] => filter === 'all' ? rows : rows.filter((row) => row.status === filter)
