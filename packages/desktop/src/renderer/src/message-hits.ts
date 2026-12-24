import { useEffect, useState } from 'react'
import type { ConversationSearchHit } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import type { OfHost } from './host-scope'
import type { CoreState } from './host-store'

const SEARCH_DELAY_MS = 200
// Of several hosts, how long one may take before the search stands as it is without it. What it
// answers later is still added.
const SLOW_HOST_MS = 5000

export type MessageHits = ReadonlyMap<string, ConversationSearchHit>
// `settled`: every host has answered, or had its time, so nothing found is nothing there.
export type HostMessageHits = { of: (host: HostKey) => MessageHits | null; settled: boolean }

type Answers = { query: string; settled: boolean; hosts: Partial<Record<HostKey, MessageHits>> }
const NONE: MessageHits = new Map()

// Asks every host's core once typing pauses, each for what was said there, and takes the answers as
// they come: a slow host keeps nobody waiting. Kept with the query they answer, so a slow reply for
// an older query cannot label rows for a newer one. An older core without the method, or a host out
// of reach, answers with no hits, which leaves title and project matches.
export function useMessageHits(query: string, hosts: readonly OfHost<{ rpc: CoreState['rpc']; includeTasks: boolean }>[]): HostMessageHits {
  const [answers, setAnswers] = useState<Answers>({ query: '', settled: false, hosts: {} })
  useEffect(() => {
    if (!query) return
    let current = true
    let left = hosts.length
    const answer = (host: HostKey, hits: MessageHits) => {
      if (!current) return
      left--
      const all = left === 0
      setAnswers((known) => {
        const same = known.query === query
        return { query, settled: all || (same && known.settled), hosts: { ...(same ? known.hosts : {}), [host]: hits } }
      })
    }
    for (const { host, value } of hosts) if (!value.rpc) answer(host, NONE)
    const timer = setTimeout(() => {
      for (const { host, value: { rpc, includeTasks } } of hosts) {
        if (!rpc) continue
        void rpc.call('conversations.search', { query: query.slice(0, 200), ...(includeTasks ? { includeTasks } : {}) })
          .catch(() => [])
          .then((found) => answer(host, new Map(found.map((hit) => [hit.conversationId, hit]))))
      }
    }, SEARCH_DELAY_MS)
    const slow = hosts.length > 1 ? setTimeout(() => setAnswers((known) => known.query === query ? { ...known, settled: true } : { query, settled: true, hosts: {} }), SEARCH_DELAY_MS + SLOW_HOST_MS) : undefined
    return () => {
      current = false
      clearTimeout(timer)
      clearTimeout(slow)
    }
  }, [hosts, query])
  const known = answers.query === query ? answers : null
  return { of: (host) => known?.hosts[host] ?? null, settled: known?.settled ?? false }
}
