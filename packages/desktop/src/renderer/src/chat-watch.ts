import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import type { ChatItem, RpcConnection } from '@antumi/protocol'
import { dropChat, setChatPage, useChat, watchChatParams } from './chat-state'
import type { HostKey } from '../../shared/backend-location'
import { useHostKey } from './core-store'
import { useSeveralHosts } from './host-links'
import { coreOf } from './hosts'

const NO_ITEMS: readonly ChatItem[] = []

// How many on this page hold each chat: the chat view, and panels answering what it waits on (a
// group chat member's, a delegation's) may show the same one at once. The first watches it and
// fetches its latest page; the last to let go drops it, so none pulls it from under another, and a
// second holder leaves the earlier pages the chat view loaded alone.
const holders = new Map<string, { count: number; letGo: () => void }>()
export const useFailedChatWatches = create<ReadonlySet<string>>()(() => new Set())

// How many keep what a chat last showed, for longer than one watch of it: a core that is back is
// watched anew, and what the last one said stays until the new one has answered.
const keepers = new Map<string, number>()

function keepChat(id: string): () => void {
  keepers.set(id, (keepers.get(id) ?? 0) + 1)
  return () => {
    const left = (keepers.get(id) ?? 1) - 1
    if (left > 0) keepers.set(id, left)
    else {
      keepers.delete(id)
      dropChat(id)
    }
  }
}

export function holdChat(rpc: Pick<RpcConnection, 'call' | 'features'>, id: string): () => void {
  const held = holders.get(id) ?? { count: 0, letGo: () => {} }
  holders.set(id, held)
  if (held.count === 0) held.letGo = keepChat(id)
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
    held.letGo()
    void rpc.call('conversations.unwatchChat', { id }).catch(() => {})
  }
}

// Holds a chat for as long as it is on show. Beside other hosts, one out of reach keeps showing what
// it last said, until its core is back and has answered anew.
export function useHeldChat(host: HostKey, id: string | null): void {
  const rpc = coreOf(host)((s) => s.rpc)
  const several = useSeveralHosts()
  const last = useRef({ host, rpc })
  if (rpc || last.current.host !== host) last.current = { host, rpc }
  const holding = rpc ?? (several ? last.current.rpc : null)
  const kept = holding ? id : null
  useEffect(() => (kept ? keepChat(kept) : undefined), [kept])
  useEffect(() => (holding && id ? holdChat(holding, id) : undefined), [holding, id])
}

// A chat's items while something shows a part of it (the island's card, a request panel), kept
// current as the chat view keeps its own.
export function useWatchedChat(conversationId: string | null): readonly ChatItem[] {
  return useWatchedChatOf(useHostKey(), conversationId)
}

// The same for what is drawn outside any host's scope, as the card that shows every host's requests.
export function useWatchedChatOf(host: HostKey, conversationId: string | null): readonly ChatItem[] {
  useHeldChat(host, conversationId)
  return useChat((s) => (conversationId ? s[conversationId]?.items : undefined)) ?? NO_ITEMS
}
