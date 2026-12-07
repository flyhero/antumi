import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { EditorSelection } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { chatReferencesIn, parseQuotes, type ChatItem, type ChatQueued, type ChatReference } from '@antumi/protocol'
import { isAgentCallDelivery } from './agent-calls'
import { NO_DELIVERIES, useChatDeliveries, withChatDeliveries, type ChatDelivery } from './chat-deliveries'
import { readMentionedText, type Mention, type MentionedText } from './chat-mentions'
import { saidText, useChat } from './chat-state'

export type HistoryDirection = 'up' | 'down'

export type ComposerHistorySession = {
  // Newest first: index 0 is the most recently sent message.
  entries: readonly MentionedText[]
  index: number
  draft: MentionedText
  draftCaret: number
}

export type ComposerHistoryCaret =
  | { kind: 'draft'; pos: number }
  | { kind: 'entry'; direction: HistoryDirection }

export type ComposerHistoryStep = {
  session: ComposerHistorySession | null
  value: MentionedText
  caret: ComposerHistoryCaret
  changed: boolean
}

export type HistoryKeyEvent = {
  key: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  repeat: boolean
  nativeEvent: { isComposing?: boolean; keyCode?: number }
}

export type HistoryEditorView = Pick<EditorView, 'state' | 'composing' | 'moveToLineBoundary' | 'dispatch'>

const NO_ITEMS: readonly ChatItem[] = []

function sameTarget(left: Mention['target'], right: Mention['target']): boolean {
  if (left.kind !== right.kind) return false
  switch (left.kind) {
    case 'file':
      return right.kind === 'file'
        && left.path === right.path
        && left.relative === right.relative
        && left.pasted?.lines === right.pasted?.lines
    case 'directory':
    case 'project':
      return (right.kind === left.kind) && left.path === right.path && left.relative === right.relative
    case 'conversation':
      return right.kind === 'conversation' && left.id === right.id && left.title === right.title
    case 'agent':
    case 'squad':
      return (right.kind === left.kind) && left.id === right.id && left.name === right.name
  }
}

function sameMentionedText(left: MentionedText, right: MentionedText): boolean {
  if (left.text !== right.text || left.mentions.length !== right.mentions.length) return false
  return left.mentions.every((mention, index) => {
    const other = right.mentions[index]
    return other !== undefined
      && mention.start === other.start
      && mention.end === other.end
      && sameTarget(mention.target, other.target)
  })
}

function recallEntry(text: string, references?: readonly ChatReference[]): MentionedText | null {
  const { body } = parseQuotes(saidText(text))
  if (body.trim() === '') return null
  return readMentionedText(body, chatReferencesIn(text, body, references))
}

// The conversation's sent user texts (newest first), stripping Antumi's wrapper notes and quotes,
// restoring mention chips, skipping empty/image-only sends, and collapsing consecutive duplicates.
export function composerHistoryEntries(
  items: readonly ChatItem[],
  deliveries: readonly ChatDelivery[] = NO_DELIVERIES,
  queue: readonly ChatQueued[] = []
): MentionedText[] {
  const merged = withChatDeliveries(items, deliveries)
  const raw: { text: string; references?: readonly ChatReference[] }[] = []
  for (const item of merged) {
    if (item.kind === 'user' && !isAgentCallDelivery(item)) {
      raw.push({ text: item.text, references: item.references })
    }
  }
  for (const queued of queue) {
    raw.push({ text: queued.text, references: queued.references })
  }
  const chronological: MentionedText[] = []
  for (const entry of raw) {
    const recalled = recallEntry(entry.text, entry.references)
    if (!recalled) continue
    const previous = chronological.at(-1)
    if (previous && sameMentionedText(previous, recalled)) continue
    chronological.push(recalled)
  }
  return chronological.reverse()
}

export function historyDirection(event: HistoryKeyEvent, composing = false): HistoryDirection | null {
  if (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return null
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
  if (event.key === 'ArrowUp') return 'up'
  if (event.key === 'ArrowDown') return 'down'
  return null
}

// Only step history when the caret is collapsed and sits on the first (↑) or last (↓) visual line,
// including soft-wrapped lines, so normal vertical cursor movement inside multiline text is untouched.
export function canStepHistoryAtSelection(
  view: Pick<EditorView, 'state' | 'moveToLineBoundary'>,
  direction: HistoryDirection
): boolean {
  const { selection, doc } = view.state
  if (selection.ranges.length !== 1) return false
  const range = selection.main
  if (!range.empty) return false
  if (doc.length === 0) return true
  if (direction === 'up') {
    if (range.head === 0) return true
    if (doc.lineAt(range.head).number > 1) return false
    return view.moveToLineBoundary(range, false, true).head === 0
  }
  if (range.head === doc.length) return true
  if (doc.lineAt(range.head).number < doc.lines) return false
  return view.moveToLineBoundary(range, true, true).head === doc.length
}

// Single-line entries keep the caret at the end for immediate editing or sending while remaining on
// the first visual line for further ↑ presses. Multiline or soft-wrapped entries start at 0 on ↑
// and at the end on ↓ so repeated stepping passes cleanly through them.
export function historyCaretPosition(
  view: Pick<EditorView, 'state' | 'moveToLineBoundary'>,
  target: ComposerHistoryCaret
): number {
  const length = view.state.doc.length
  if (target.kind === 'draft') return Math.max(0, Math.min(target.pos, length))
  if (target.direction === 'down' || length === 0) return length
  if (view.state.doc.lines > 1) return 0
  return view.moveToLineBoundary(EditorSelection.cursor(length), false, true).head === 0 ? length : 0
}

export function stepComposerHistory(
  session: ComposerHistorySession | null,
  direction: HistoryDirection,
  current: MentionedText,
  currentCaret: number,
  loadEntries: () => readonly MentionedText[]
): ComposerHistoryStep | null {
  if (direction === 'up') {
    if (session === null) {
      const entries = loadEntries()
      const first = entries[0]
      if (!first) return null
      return {
        session: { entries, index: 0, draft: current, draftCaret: currentCaret },
        value: { text: first.text, mentions: first.mentions },
        caret: { kind: 'entry', direction: 'up' },
        changed: true
      }
    }
    const nextIndex = session.index + 1
    const target = session.entries[nextIndex]
    if (!target) {
      return {
        session,
        value: current,
        caret: { kind: 'entry', direction: 'up' },
        changed: false
      }
    }
    return {
      session: { ...session, index: nextIndex },
      value: { text: target.text, mentions: target.mentions },
      caret: { kind: 'entry', direction: 'up' },
      changed: true
    }
  }

  if (session === null) return null
  if (session.index === 0) {
    return {
      session: null,
      value: { text: session.draft.text, mentions: session.draft.mentions },
      caret: { kind: 'draft', pos: session.draftCaret },
      changed: true
    }
  }
  const nextIndex = session.index - 1
  const target = session.entries[nextIndex]
  if (!target) return null
  return {
    session: { ...session, index: nextIndex },
    value: { text: target.text, mentions: target.mentions },
    caret: { kind: 'entry', direction: 'down' },
    changed: true
  }
}

// Reads chat history on demand when ↑/↓ is pressed instead of subscribing to useChat, so streaming
// deltas never re-render the composer.
export function useComposerHistory({ conversationId, input, value, setValue, queue, disabled }: {
  conversationId: string
  input: RefObject<HistoryEditorView | null>
  value: MentionedText
  setValue: (value: MentionedText) => void
  queue: readonly ChatQueued[]
  disabled: boolean
}): {
  browsing: boolean
  onKeyDown: (event: HistoryKeyEvent & { preventDefault(): void }) => boolean
  reset: () => void
} {
  const [browsing, setBrowsing] = useState(false)
  const sessionRef = useRef<ComposerHistorySession | null>(null)
  const appliedRef = useRef<MentionedText | null>(null)
  const pendingCaretRef = useRef<ComposerHistoryCaret | null>(null)
  const queueRef = useRef(queue)
  queueRef.current = queue

  const reset = useCallback(() => {
    sessionRef.current = null
    appliedRef.current = null
    pendingCaretRef.current = null
    setBrowsing(false)
  }, [])

  useEffect(() => {
    reset()
  }, [conversationId, reset])

  useEffect(() => {
    if (disabled && sessionRef.current !== null) reset()
  }, [disabled, reset])

  useLayoutEffect(() => {
    if (pendingCaretRef.current && value === appliedRef.current) {
      const target = pendingCaretRef.current
      pendingCaretRef.current = null
      if (sessionRef.current === null) appliedRef.current = null
      const view = input.current
      if (view) {
        const anchor = historyCaretPosition(view, target)
        view.dispatch({ selection: { anchor }, scrollIntoView: true })
      }
      return
    }
    // Any user edit or external update ends history browsing and clears any pending caret so ↓
    // cannot discard the edited draft and stale pending state cannot bypass boundary checks.
    if ((sessionRef.current !== null || pendingCaretRef.current !== null) && value !== appliedRef.current) {
      sessionRef.current = null
      appliedRef.current = null
      pendingCaretRef.current = null
      setBrowsing(false)
    }
  }, [input, value])

  const onKeyDown = (event: HistoryKeyEvent & { preventDefault(): void }): boolean => {
    if (disabled) return false
    const view = input.current
    if (!view || view.state.readOnly) return false
    const direction = historyDirection(event, view.composing)
    if (!direction) return false
    // If the prior step has not committed to React/CodeMirror yet, step from that pending value
    // and draft caret so rapid ↓ then ↑ never overwrites the original draft with the stale entry.
    const currentValue = pendingCaretRef.current !== null && appliedRef.current !== null ? appliedRef.current : value
    const currentCaret = pendingCaretRef.current?.kind === 'draft' ? pendingCaretRef.current.pos : view.state.selection.main.head
    // Avoid overshooting from a held ↑ while moving up through a multiline draft into history.
    if (direction === 'up' && sessionRef.current === null && event.repeat && currentValue.text !== '') return false
    if (pendingCaretRef.current === null && !canStepHistoryAtSelection(view, direction)) return false

    const step = stepComposerHistory(
      sessionRef.current,
      direction,
      currentValue,
      currentCaret,
      () => composerHistoryEntries(
        useChat.getState()[conversationId]?.items ?? NO_ITEMS,
        useChatDeliveries.getState()[conversationId] ?? NO_DELIVERIES,
        queueRef.current
      )
    )
    if (!step) return false
    event.preventDefault()
    if (!step.changed) return true
    sessionRef.current = step.session
    appliedRef.current = step.value
    pendingCaretRef.current = step.caret
    setBrowsing(step.session !== null)
    setValue(step.value)
    return true
  }

  return { browsing, onKeyDown, reset }
}
