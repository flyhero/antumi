import { useEffect, useState } from 'react'
import { RpcError, type AgentPreviewRef, type RpcConnection } from '@antumi/protocol'
import { AGENT_PREVIEW_SCHEME } from '../../shared/agent-preview'
import { askConfirm } from './confirm-dialog'
import { perform, useCore, useHostKey } from './core-store'
import { previewUrl, urlPath } from './file-links'
import { t } from './i18n'
import { coreOf } from './hosts'
import type { HostKey } from '../../shared/backend-location'

const OUTSIDE = 'visualization-outside-workspace'
const PAGE = /^[a-f0-9-]{36}$/

export const previewOutside = (error: unknown): boolean => error instanceof RpcError && error.reason === OUTSIDE

// The host comes from the caller: a conversation read in a chat platform's record is in no host's list.
export async function authorizePreview(host: HostKey, reference: AgentPreviewRef): Promise<boolean> {
  const connection = coreOf(host).getState().rpc
  const accepted = await askConfirm({ message: t('ChatPreview.confirmFile', { path: reference.path }), confirm: t('ChatPreview.allowFile') })
  return accepted && connection === coreOf(host).getState().rpc && Boolean(await perform(host, (rpc) => rpc.call('previews.grant', reference)))
}

export type PreviewAccess = { status: 'checking' } | { status: 'blocked' } | { status: 'unavailable' } | { status: 'ready'; url: string; external: boolean }

export function useAgentPreviews(conversationId: string, paths: string[], generation: number) {
  const host = useHostKey()
  const rpc = useCore((state) => state.rpc)
  const scoped = rpc?.features.includes('scoped-agent-previews') ?? false
  const key = JSON.stringify([conversationId, generation, paths])
  const [result, setResult] = useState<{ key: string; rpc: RpcConnection; files: Map<string, PreviewAccess> }>()
  useEffect(() => {
    if (!scoped || !rpc) return
    const [id, , files]: [string, number, string[]] = JSON.parse(key)
    const pages = new Set<string>()
    let canceled = false
    const close = (page: string) => { void window.antumi?.agentPreviewRemove?.(page).catch(() => {}) }
    void Promise.all(files.map(async (path): Promise<[string, PreviewAccess]> => {
      const reference = { conversationId: id, path }
      try {
        const { external } = await rpc.call('previews.check', reference)
        if (canceled) return [path, { status: 'unavailable' }]
        const page = await window.antumi?.agentPreviewCreate?.(host, reference)
        if (typeof page !== 'string' || !PAGE.test(page)) return [path, { status: 'unavailable' }]
        if (canceled) close(page)
        else pages.add(page)
        const url = window.antumi?.web ? window.antumi.web.frameUrl(page) : `${AGENT_PREVIEW_SCHEME}://${page}${urlPath(path)}`
        return [path, url ? { status: 'ready', url, external } : { status: 'unavailable' }]
      } catch (error) {
        return [path, { status: previewOutside(error) ? 'blocked' : 'unavailable' }]
      }
    })).then((files) => { if (!canceled) setResult({ key, rpc, files: new Map(files) }) })
    return () => {
      canceled = true
      pages.forEach(close)
    }
  }, [host, key, rpc, scoped])
  return (path: string): PreviewAccess => {
    if (!rpc) return { status: 'checking' }
    if (!scoped) return { status: 'ready', url: `${previewUrl(host, path)}?v=${generation}`, external: false }
    return (result?.rpc === rpc && result.key === key ? result.files.get(path) : undefined) ?? { status: 'checking' }
  }
}
