import { issuePassesFilter, type AutoInvestigationFilter, type SourceIssue } from '@antumi/protocol'

// The fields matched against the tracker's own names, which only the tracker can tell.
export const NAMED_FILTER_FIELDS = ['types', 'priorities', 'statuses'] as const
export type NamedFilterField = (typeof NAMED_FILTER_FIELDS)[number]

// A value the filter can take: `word` goes in the filter, `count` is how many issues at hand have it.
export type FilterChoice = { word: string; label: string; count: number }
export type FilterChoices = Record<NamedFilterField, FilterChoice[]>

export const splitWords = (text: string) => [...new Set(text.split(/[,，、]/).map((word) => word.trim().slice(0, 100)).filter(Boolean))].slice(0, 50)

// Whether the filter takes a word for this value, by the rule core applies.
const passes = (field: NamedFilterField, word: string, issue: SourceIssue) => issuePassesFilter({ [field]: [word] }, issue)

const nameOf = (field: NamedFilterField, issue: SourceIssue) =>
  field === 'types' ? issue.type : field === 'priorities' ? issue.priority : issue.status

function choicesOf(field: NamedFilterField, issues: readonly SourceIssue[]): FilterChoice[] {
  const found = new Map<string, FilterChoice>()
  for (const issue of issues) {
    const word = nameOf(field, issue)?.trim()
    if (!word) continue
    const known = found.get(word.toLowerCase())
    if (known) known.count++
    else found.set(word.toLowerCase(), { word, label: word, count: 1 })
  }
  return [...found.values()].sort((a, b) => b.count - a.count)
}

// What the issues at hand hold, most common first, then the types the plugin says its tracker has.
// Those go in by id: their label may not be the name their issues carry.
export function filterChoices(issues: readonly SourceIssue[], declared: readonly { id: string; label: string }[]): FilterChoices {
  const unseen = declared.filter((type) => !issues.some((issue) => passes('types', type.id, issue) || passes('types', type.label, issue)))
  return {
    types: [...choicesOf('types', issues), ...unseen.map((type) => ({ word: type.id, label: type.label, count: 0 }))],
    priorities: choicesOf('priorities', issues),
    statuses: choicesOf('statuses', issues)
  }
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

export const isChosen = (choice: FilterChoice, words: readonly string[]) => words.some((word) => same(word, choice.word))

export function toggleChoice(choice: FilterChoice, words: readonly string[]): string[] {
  return isChosen(choice, words) ? words.filter((word) => !same(word, choice.word)) : [...words, choice.word]
}

// The words that are no value known here. Nothing to compare with says nothing about them.
export function unknownWords(field: NamedFilterField, words: readonly string[], choices: readonly FilterChoice[], issues: readonly SourceIssue[]): string[] {
  if (!issues.length && !choices.length) return []
  return words.filter((word) => !choices.some((choice) => same(word, choice.word) || same(word, choice.label)) && !issues.some((issue) => passes(field, word, issue)))
}

export const matchingIssues = (filter: AutoInvestigationFilter, issues: readonly SourceIssue[]) => issues.filter((issue) => issuePassesFilter(filter, issue))
