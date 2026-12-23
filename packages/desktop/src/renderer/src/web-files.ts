import { RpcError, type RpcConnection, type WebAccessStatus } from '@antumi/protocol'
import { create } from 'zustand'
import { useCore } from './core-store'
import { putWebFiles } from './desktop-bridge'
import { t } from './i18n'

// A backend on another machine has no interface files to serve to browsers until this app gives it its
// own (docs/WEB.md, 版本): when web access is turned on there, and once after an update.
export const useWebFiles = create<{ sending: boolean; error: string | null }>()(() => ({ sending: false, error: null }))

export const lacksFiles = (status: WebAccessStatus): boolean => status.enabled && status.state === 'missing-files'

export async function sendWebFiles(rpc: RpcConnection): Promise<void> {
  if (useWebFiles.getState().sending) return
  useWebFiles.setState({ sending: true, error: null })
  let error: string | null = null
  try {
    const put = await putWebFiles()
    if (put && 'error' in put) error = put.error
    else if (put) await rpc.call('web.provideFiles', { path: put.path })
  } catch (failure) {
    error = failure instanceof RpcError && failure.reason === 'web-files-invalid' ? t('WebAccess.filesOtherVersion')
      : failure instanceof Error ? failure.message : String(failure)
  }
  useWebFiles.setState({ sending: false, error })
}

// Tried once by itself: a failure waits for the user, who sees why in the settings and tries again
// there. Turning web access off, or having it run, is a fresh start.
let tried = false

function follow(rpc: RpcConnection, status: WebAccessStatus): void {
  if (!lacksFiles(status)) {
    if (status.state === 'off' || status.state === 'running') {
      tried = false
      useWebFiles.setState({ error: null })
    }
    return
  }
  if (tried) return
  tried = true
  void sendWebFiles(rpc)
}

export function startWebFiles(): void {
  if (!window.antumi?.putWebFiles) return
  let followed: RpcConnection | null = null
  const watch = (rpc: RpcConnection | null) => {
    if (rpc === followed) return
    followed = rpc
    if (!rpc?.features.includes('web-access')) return
    rpc.on('web.changed', ({ status }) => follow(rpc, status))
    void rpc.call('web.status', {}).then((status) => follow(rpc, status), () => {})
  }
  watch(useCore.getState().rpc)
  useCore.subscribe((next) => watch(next.rpc))
}
