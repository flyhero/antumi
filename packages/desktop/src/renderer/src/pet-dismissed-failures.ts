import { conversationCrashed, type Conversation, type WorkFailureNotice } from '@antumi/protocol'
import { create } from 'zustand'

const STORAGE_KEY = 'antumi.petDismissedFailures'
const MAX_DISMISSED_FAILURES = 200

export function crashFailureKey(conversation: Conversation): string | null {
  if (!conversationCrashed(conversation)) return null
  return `crash:${conversation.id}:${conversation.lastExit?.at ?? conversation.updatedAt}:${conversation.lastExit?.code ?? 'x'}`
}

export function workFailureKey(workFailure: WorkFailureNotice | null | undefined, conversationId: string): string | null {
  if (!workFailure || workFailure.conversationId !== conversationId) return null
  return `work:${workFailure.id}`
}

export function conversationFailureKeys(conversation: Conversation, workFailure?: WorkFailureNotice | null): string[] {
  const keys: string[] = []
  const crash = crashFailureKey(conversation)
  if (crash) keys.push(crash)
  const live = workFailureKey(workFailure, conversation.id)
  if (live) keys.push(live)
  return keys
}

function readStoredKeys(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const valid = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
    return valid.slice(-MAX_DISMISSED_FAILURES)
  } catch {
    return []
  }
}

function mergeKeys(existing: readonly string[], incoming: readonly string[]): string[] {
  const next = new Set(existing)
  for (const key of incoming) {
    if (!key) continue
    next.delete(key)
    next.add(key)
  }
  return [...next].slice(-MAX_DISMISSED_FAILURES)
}

export const useDismissedPetFailures = create<{ keys: ReadonlySet<string> }>()(() => ({
  keys: new Set(readStoredKeys())
}))

export function dismissPetFailures(keys: readonly string[]): void {
  const current = useDismissedPetFailures.getState().keys
  const fresh = keys.filter((key) => key.length > 0 && !current.has(key))
  if (fresh.length === 0) return
  const merged = mergeKeys([...current, ...readStoredKeys()], fresh)
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(merged))
  } catch {
    // Storage full or unavailable: dismissal still holds for this session.
  }
  useDismissedPetFailures.setState({ keys: new Set(merged) })
}

export function dismissConversationFailure(conversation: Conversation, workFailure?: WorkFailureNotice | null): void {
  const keys = conversationFailureKeys(conversation, workFailure)
  if (keys.length > 0) dismissPetFailures(keys)
}

// Keep dismissed failure keys synchronized across the main window and standalone desktop pet window.
export function followDismissedPetFailures(): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== STORAGE_KEY) return
    useDismissedPetFailures.setState({ keys: new Set(readStoredKeys()) })
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
