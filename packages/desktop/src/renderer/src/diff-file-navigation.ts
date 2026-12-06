import type { ChangedFile } from '@antumi/protocol'
import { orderedChangedFiles } from './changed-file-tree'
import type { ShortcutPlatform } from '../../shared/keyboard-shortcuts'

export type DiffFileNavigation = {
  // Zero-based position in the ordered file list.
  index: number
  total: number
  onPrevious: (() => void) | null
  onNext: (() => void) | null
}

export type ProjectChangedFile = {
  project: string
  // Absolute folder where the diff runs (a task's worktree, or the conversation's project folder).
  root?: string
  file: string
}

export type DiffShortcutEvent = {
  key: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  defaultPrevented?: boolean
  isComposing?: boolean
  keyCode?: number
  target?: EventTarget | null
}

// Mirrors CommitFiles's visual grouping: files sharing a directory stay together in first-seen folder order.
export function groupCommitFiles(files: readonly ChangedFile[]): [string, ChangedFile[]][] {
  const folders = new Map<string, ChangedFile[]>()
  for (const file of files) {
    const slash = file.path.lastIndexOf('/')
    const folder = slash >= 0 ? file.path.slice(0, slash) : ''
    const existing = folders.get(folder)
    if (existing) existing.push(file)
    else folders.set(folder, [file])
  }
  return [...folders]
}

export function orderedCommitFiles(files: readonly ChangedFile[]): string[] {
  return groupCommitFiles(files).flatMap(([, entries]) => entries.map((entry) => entry.path))
}

export function flattenInspectorChanges(
  groups: readonly { project: string; root?: string; files: readonly ChangedFile[] }[],
  view: 'list' | 'tree'
): ProjectChangedFile[] {
  return groups.flatMap((group) =>
    orderedChangedFiles(group.files, view).map((entry) => ({
      project: group.project,
      root: group.root ?? group.project,
      file: entry.path
    }))
  )
}

function normalizePath(path: string): string {
  const forward = path.replaceAll('\\', '/')
  if (forward === '/' || forward === '//') return forward
  return forward.replace(/\/+$/, '')
}

function normalizeRelative(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

function isWindowsPath(path: string): boolean {
  return /^[a-z]:[\\/]|^\\\\|^\/\//i.test(path)
}

function isAbsolutePath(path: string): boolean {
  return /^(?:\/|[a-z]:\/|\/\/)/i.test(path.replaceAll('\\', '/'))
}

function samePath(left: string, right: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? left.toLowerCase() === right.toLowerCase() : left === right
}

function isSameOrAncestor(ancestor: string, descendant: string, caseInsensitive: boolean): boolean {
  const a = normalizePath(ancestor)
  const d = normalizePath(descendant)
  if (!a || !d) return false
  if (samePath(a, d, caseInsensitive)) return true
  const prefix = a === '/' ? '/' : `${a}/`
  return caseInsensitive ? d.toLowerCase().startsWith(prefix.toLowerCase()) : d.startsWith(prefix)
}

// Finds the currently open inspector file even when opened from chat with an absolute path.
// For absolute paths, the inferred git root (stripping the candidate's repo-relative suffix) must be
// the project/worktree root itself or an ancestor directory (when the user opened a repo subfolder).
export function findProjectChangedFileIndex(
  entries: readonly ProjectChangedFile[],
  selected: { project: string; file: string; root?: string }
): number {
  const selectedRoot = selected.root ?? selected.project
  const caseInsensitive = isWindowsPath(selected.file) || isWindowsPath(selectedRoot) || isWindowsPath(selected.project)
  if (!isAbsolutePath(selected.file)) {
    const relative = normalizeRelative(selected.file)
    return entries.findIndex((entry) =>
      entry.project === selected.project && samePath(normalizeRelative(entry.file), relative, caseInsensitive)
    )
  }

  const absSelected = normalizePath(selected.file)
  let bestIndex = -1
  let bestLength = -1
  let tie = false
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (!entry || entry.project !== selected.project) continue
    const rel = normalizeRelative(entry.file)
    if (!rel) continue
    const suffix = `/${rel}`
    const endsWith = caseInsensitive
      ? absSelected.toLowerCase().endsWith(suffix.toLowerCase())
      : absSelected.endsWith(suffix)
    if (!endsWith) continue
    const inferredRoot = absSelected.slice(0, absSelected.length - suffix.length) || '/'
    const root = selected.root ?? entry.root ?? entry.project
    if (!isSameOrAncestor(inferredRoot, root, caseInsensitive)) continue
    if (rel.length > bestLength) {
      bestIndex = i
      bestLength = rel.length
      tie = false
    } else if (rel.length === bestLength) {
      tie = true
    }
  }
  return tie ? -1 : bestIndex
}

export function createDiffFileNavigation<T>(
  entries: readonly T[],
  index: number,
  onSelect: (entry: T) => void
): DiffFileNavigation | null {
  if (entries.length <= 1 || index < 0 || index >= entries.length) return null
  const previous = index > 0 ? entries[index - 1] : undefined
  const next = index < entries.length - 1 ? entries[index + 1] : undefined
  return {
    index,
    total: entries.length,
    onPrevious: previous !== undefined ? () => onSelect(previous) : null,
    onNext: next !== undefined ? () => onSelect(next) : null
  }
}

export function diffStepShortcutLabel(direction: 'previous' | 'next', platform: ShortcutPlatform): string {
  const arrow = direction === 'previous' ? '↑' : '↓'
  return platform === 'darwin' ? `⌥${arrow}` : `Alt+${arrow}`
}

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'reset'])

function isEditableElement(target: EventTarget | null | undefined): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false
  if (target.closest('textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm, .cm-editor')) return true
  const input = target.closest('input')
  if (!input) return false
  return !NON_TEXT_INPUTS.has(input.getAttribute('type')?.toLowerCase() ?? '')
}

// Local Alt+ArrowUp/Down stepping: never steals keys from text inputs, editors, terminals, IME, or overlays.
export function diffNavigationDirection(
  event: DiffShortcutEvent,
  context: { blocked?: boolean; activeElement?: EventTarget | null } = {}
): -1 | 0 | 1 {
  if (context.blocked) return 0
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return 0
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 0
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return 0
  if (isEditableElement(event.target) || isEditableElement(context.activeElement)) return 0
  return event.key === 'ArrowUp' ? -1 : 1
}

type DiffNavElement = {
  getClientRects(): { length: number }
  closest(selector: string): DiffNavElement | null
  querySelector(selector: string): DiffNavElement | null
  ownerDocument?: { querySelectorAll(selector: string): Iterable<DiffNavElement> } | null
}

function isDiffNavElement(node: unknown): node is DiffNavElement {
  return typeof Element !== 'undefined' && node instanceof Element
}

function ownerDiffOf(node: EventTarget | null): DiffNavElement | null {
  if (!isDiffNavElement(node)) return null
  return node.closest('.file-diff[data-diff-nav]') ?? node.closest('.side-panel')?.querySelector('.file-diff[data-diff-nav]') ?? null
}

// When both the main inspector and the docked Git panel show a diff at once, route Alt+Arrow
// exclusively to the focused diff/panel; fall back globally only when a single diff is visible.
export function ownsDiffNavigation(
  diffElement: DiffNavElement | null,
  target: EventTarget | null,
  activeElement: EventTarget | null
): boolean {
  if (!diffElement || !diffElement.getClientRects().length) return false
  const owned = ownerDiffOf(target) ?? ownerDiffOf(activeElement)
  if (owned) return owned === diffElement
  const ownerDocument = diffElement.ownerDocument
  if (!ownerDocument) return true
  const visible = [...ownerDocument.querySelectorAll('.file-diff[data-diff-nav]')].filter((el) => el.getClientRects().length > 0)
  return visible.length === 1 && visible[0] === diffElement
}
