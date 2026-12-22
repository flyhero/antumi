import { describe, expect, it } from 'vitest'
import { AutoInvestigationFilter, isFilterSet, issuePassesFilter } from './source-filter'

const issue = { title: 'Crash when saving [wip]', status: 'Open', type: 'Bug', typeId: '10004', priority: 'High' }

describe('issuePassesFilter', () => {
  it('lets everything through with no filter or only empty lists', () => {
    expect(issuePassesFilter(undefined, issue)).toBe(true)
    expect(issuePassesFilter({}, issue)).toBe(true)
    expect(issuePassesFilter({ types: [], titleExcludes: [] }, issue)).toBe(true)
    expect(isFilterSet({ types: [] })).toBe(false)
    expect(isFilterSet({ types: ['Bug'] })).toBe(true)
  })

  it('matches any word of a list, by name or id, ignoring case', () => {
    expect(issuePassesFilter({ types: ['story', 'bug'] }, issue)).toBe(true)
    expect(issuePassesFilter({ types: ['10004'] }, issue)).toBe(true)
    expect(issuePassesFilter({ types: ['Story'] }, issue)).toBe(false)
    expect(issuePassesFilter({ priorities: ['high', 'highest'] }, issue)).toBe(true)
    expect(issuePassesFilter({ statuses: ['In Progress'] }, issue)).toBe(false)
  })

  it('needs every list that is set to pass', () => {
    expect(issuePassesFilter({ types: ['Bug'], priorities: ['Low'] }, issue)).toBe(false)
    expect(issuePassesFilter({ types: ['Bug'], priorities: ['High'], statuses: ['Open'] }, issue)).toBe(true)
  })

  it('has no priority to match for an issue without one', () => {
    expect(issuePassesFilter({ priorities: ['High'] }, { ...issue, priority: null })).toBe(false)
    expect(issuePassesFilter({ types: ['Bug'] }, { ...issue, priority: null })).toBe(true)
  })

  it('reads title words as parts of the title', () => {
    expect(issuePassesFilter({ titleIncludes: ['crash'] }, issue)).toBe(true)
    expect(issuePassesFilter({ titleIncludes: ['timeout', 'login'] }, issue)).toBe(false)
    expect(issuePassesFilter({ titleExcludes: ['[WIP]'] }, issue)).toBe(false)
    expect(issuePassesFilter({ titleIncludes: ['crash'], titleExcludes: ['draft'] }, issue)).toBe(true)
  })

  it('refuses blank words and keeps a trimmed one', () => {
    expect(AutoInvestigationFilter.safeParse({ types: [''] }).success).toBe(false)
    expect(AutoInvestigationFilter.parse({ types: [' Bug '] }).types).toEqual(['Bug'])
  })
})
