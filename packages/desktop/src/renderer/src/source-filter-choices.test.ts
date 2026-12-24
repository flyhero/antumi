import { describe, expect, it } from 'vitest'
import { issuePassesFilter, type SourceIssue } from '@antumi/protocol'
import { filterChoices, isChosen, matchingIssues, toggleChoice, unknownWords } from './source-filter-choices'

const issue = (key: string, overrides: Partial<SourceIssue> = {}): SourceIssue => ({
  key, title: key, url: `https://demo.test/${key}`, status: 'open', statusCategory: 'todo', type: 'Issue', typeId: 'issue', priority: null, updatedAt: null, ...overrides
})
const pull = issue('3', { type: 'Pull Request', typeId: 'pull-request' })
const declared = [{ id: 'issue', label: 'Issue' }, { id: 'pull-request', label: 'Pull Request' }]

describe('source filter choices', () => {
  it('offers the values the issues hold, most common first', () => {
    const choices = filterChoices([pull, issue('1'), issue('2', { status: 'Open', priority: 'P1' })], declared)
    expect(choices.types).toEqual([{ word: 'Issue', label: 'Issue', count: 2 }, { word: 'Pull Request', label: 'Pull Request', count: 1 }])
    expect(choices.statuses).toEqual([{ word: 'open', label: 'open', count: 3 }])
    expect(choices.priorities).toEqual([{ word: 'P1', label: 'P1', count: 1 }])
  })

  it('offers a declared type no issue has yet, by a word its issues will match', () => {
    const types = filterChoices([issue('1')], declared).types
    expect(types[1]).toEqual({ word: 'pull-request', label: 'Pull Request', count: 0 })
    expect(issuePassesFilter({ types: ['pull-request'] }, pull)).toBe(true)
  })

  it('names the words that match no known value', () => {
    const issues = [issue('1')]
    const { types, priorities } = filterChoices(issues, declared)
    expect(unknownWords('types', ['PR', 'issue', 'pull request'], types, issues)).toEqual(['PR'])
    expect(unknownWords('priorities', ['High'], priorities, issues)).toEqual(['High'])
    expect(unknownWords('types', ['PR'], [], [])).toEqual([])
  })

  it('adds and removes a choice whatever its case', () => {
    const [choice] = filterChoices([issue('1')], []).types
    if (!choice) throw new Error('no choice')
    expect(toggleChoice(choice, ['Bug'])).toEqual(['Bug', 'Issue'])
    expect(isChosen(choice, ['ISSUE'])).toBe(true)
    expect(toggleChoice(choice, ['ISSUE', 'Bug'])).toEqual(['Bug'])
  })

  it('counts the issues that pass every field', () => {
    expect(matchingIssues({ types: ['PR'] }, [issue('1'), pull])).toEqual([])
    expect(matchingIssues({ types: ['Pull Request'], titleExcludes: ['wip'] }, [issue('1'), pull])).toEqual([pull])
  })
})
