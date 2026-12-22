import { z } from 'zod'
import type { SourceIssue } from './source'

const Words = z.array(z.string().trim().min(1).max(100)).max(50).optional()

// Which issues automation takes up by itself (AutoInvestigationConfig.filter). Each list left out
// or empty puts no limit on that field; an issue must pass every list that is set, and match any
// one of the words in it. Issues the filter leaves out are not recorded, so they are taken up
// once an edit or a looser filter lets them through. Starting one by hand ignores it.
export const AutoInvestigationFilter = z.object({
  // The tracker's names for the type, priority and status (the type may be given by its id too).
  types: Words,
  priorities: Words,
  statuses: Words,
  // Words the title has to contain one of, and ones it must not contain any of.
  titleIncludes: Words,
  titleExcludes: Words
})
export type AutoInvestigationFilter = z.infer<typeof AutoInvestigationFilter>

const same = (a: string | null | undefined, b: string) => a !== null && a !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase()
const within = (text: string, words: string[]) => words.some((word) => text.toLowerCase().includes(word.toLowerCase()))

export function isFilterSet(filter: AutoInvestigationFilter | undefined): boolean {
  return !!filter && Object.values(filter).some((words) => words !== undefined && words.length > 0)
}

export function issuePassesFilter(filter: AutoInvestigationFilter | undefined, issue: Pick<SourceIssue, 'title' | 'status' | 'type' | 'typeId' | 'priority'>): boolean {
  if (!filter) return true
  const { types, priorities, statuses, titleIncludes, titleExcludes } = filter
  if (types?.length && !types.some((type) => same(issue.type, type) || same(issue.typeId, type))) return false
  if (priorities?.length && !priorities.some((priority) => same(issue.priority, priority))) return false
  if (statuses?.length && !statuses.some((status) => same(issue.status, status))) return false
  if (titleIncludes?.length && !within(issue.title, titleIncludes)) return false
  return !(titleExcludes?.length && within(issue.title, titleExcludes))
}
