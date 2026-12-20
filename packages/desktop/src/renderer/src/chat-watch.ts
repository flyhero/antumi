import { useEffect } from 'react'
import { create } from 'zustand'
import type { ChatItem, RpcConnection } from '@antumi/protocol'
import { dropChat, setChatPage, useChat, watchChatParams } from './chat-state'
import { useCore } from './core-store'

const NO_ITEMS: readonly ChatItem[] = []

// How many on this page hold each chat: the chat view, and panels answering what it waits on (a
// group chat member's, a delegation's) may show the same one at once. The first watches it and
// fetches its latest page; the last to let go drops it, so none pulls it from under another, and a
// second holder leaves the earlier pages the chat view loaded alone.
const holders = new Map<string, { count: number }>()
export const useFailedChatWatches = create<ReadonlySet<string>>()(() => new Set())

export function holdChat(rpc: Pick<RpcConnection, 'call' | 'features'>, id: string): () => void {
  const held = holders.get(id) ?? { count: 0 }
  holders.set(id, held)
  held.count++
  // The page arrives for whoever holds the chat by then, which may be a later holder.
  if (held.count === 1) {
    rpc.call('conversations.watchChat', watchChatParams(rpc, id)).then(
      // A reply to an earlier visit, arriving after the chat was let go and held again, is not this one's.
      (result) => holders.get(id) === held && setChatPage(id, result),
      () => {
        // A failed request must not hide local retry actions.
        if (holders.get(id) === held) useFailedChatWatches.setState((ids) => new Set(ids).add(id), true)
      }
    )
  }
  let released = false
  return () => {
    if (released) return
    released = true
    held.count--
    if (held.count > 0) return
    holders.delete(id)
    if (useFailedChatWatches.getState().has(id)) {
      const failed = new Set(useFailedChatWatches.getState())
      failed.delete(id)
      useFailedChatWatches.setState(failed, true)
    }
    dropChat(id)
    void rpc.call('conversations.unwatchChat', { id }).catch(() => {})
  }
}

// A chat's items while something shows a part of it (the island's card, a request panel), kept
// current as the chat view keeps its own.
export function useWatchedChat(conversationId: string | null): readonly ChatItem[] {
  const rpc = useCore((s) => s.rpc)
  useEffect(() => {
    if (!rpc || !conversationId) return
    return holdChat(rpc, conversationId)
  }, [rpc, conversationId])
  return useChat((s) => (conversationId ? s[conversationId]?.items : undefined)) ?? NO_ITEMS
}
