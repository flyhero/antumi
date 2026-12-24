import { RpcError, type RpcConnection, type WebAccessStatus } from '@antumi/protocol'
import { putWebFiles } from './desktop-bridge'
import { t } from './i18n'
import { coreOf, perHost } from './hosts'
import type { HostKey } from '../../shared/backend-location'
import { createPerHostStore } from './per-host-store'

// A backend on another machine has no interface files to serve to browsers until this app gives it its
// own (docs/WEB.md, 版本): when web access is turned on there, and once after an update.
export const useWebFiles = createPerHostStore<{ sending: boolean; error: string | null }>(() => ({ sending: false, error: null }))

export const lacksFiles = (status: WebAccessStatus): boolean => status.enabled && status.state === 'missing-files'

export async function sendWebFiles(host: HostKey, rpc: RpcConnection): Promise<void> {
  if (useWebFiles.of(host).getState().sending) return
  useWebFiles.of(host).setState({ sending: true, error: null })
  let error: string | null = null
  try {
    const put = await putWebFiles(host)
    if (put && 'error' in put) error = put.error
    else if (put) await rpc.call('web.provideFiles', { path: put.path })
  } catch (failure) {
    error = failure instanceof RpcError && failure.reason === 'web-files-invalid' ? t('WebAccess.filesOtherVersion')
      : failure instanceof Error ? failure.message : String(failure)
  }
  useWebFiles.of(host).setState({ sending: false, error })
}

// Tried once by itself: a failure waits for the user, who sees why in the settings and tries again
// there. Turning web access off, or having it run, is a fresh start.
const tryOf = perHost(() => ({ tried: false }))

function follow(host: HostKey, rpc: RpcConnection, status: WebAccessStatus): void {
  if (!lacksFiles(status)) {
    if (status.state === 'off' || status.state === 'running') {
      tryOf(host).tried = false
      useWebFiles.of(host).setState({ error: null })
    }
    return
  }
  if (tryOf(host).tried) return
  tryOf(host).tried = true
  void sendWebFiles(host, rpc)
}

export function startWebFiles(host: HostKey): () => void {
  if (!window.antumi?.putWebFiles) return () => {}
  let followed: RpcConnection | null = null
  const watch = (rpc: RpcConnection | null) => {
    if (rpc === followed) return
    followed = rpc
    if (!rpc?.features.includes('web-access')) return
    rpc.on('web.changed', ({ status }) => follow(host, rpc, status))
    void rpc.call('web.status', {}).then((status) => follow(host, rpc, status), () => {})
  }
  watch(coreOf(host).getState().rpc)
  return coreOf(host).subscribe((next) => watch(next.rpc))
}
