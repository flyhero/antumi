import { useEffect } from 'react'
import { create } from 'zustand'
import type { HostKey } from '../../shared/backend-location'
import { HostDaemonBuild, StaleDaemonStop, type DaemonBuildState as DaemonBuild, type StaleDaemonStop as StaleStop } from '../../shared/daemon-build'
import { showError } from './window-store'
import { t } from './i18n'

// The daemon of each host whose build main can tell; none for a host that is off.
export const useStaleDaemon = create<{ builds: readonly HostDaemonBuild[] }>()(() => ({ builds: [] }))

function accept(value: unknown): void {
  const parsed = HostDaemonBuild.array().safeParse(value)
  if (parsed.success) useStaleDaemon.setState({ builds: parsed.data })
}

export function useStaleDaemonFeed(): void {
  useEffect(() => {
    const bridge = window.antumi
    if (!bridge?.daemonBuilds) return
    const stop = bridge.onDaemonBuilds?.(accept)
    void bridge.daemonBuilds().then(accept, () => {})
    return () => { stop?.() }
  }, [])
}

export async function replaceStaleDaemon(host: HostKey, confirmed?: string[]): Promise<StaleStop | null> {
  const answer = await window.antumi?.replaceStaleDaemon?.(host, confirmed)
  if (answer === undefined) {
    showError(t('StaleDaemon.replaceFailed'))
    return null
  }
  const parsed = StaleDaemonStop.safeParse(answer)
  void window.antumi?.daemonBuilds?.().then(accept, () => {})
  if (!parsed.success || !parsed.data.stopped) showError(t('StaleDaemon.replaceFailed'))
  return parsed.success ? parsed.data : null
}

export function leftoverName(state: DaemonBuild | null): string | null {
  if (!state?.stale) return null
  if (state.bundle) return state.bundle.split(/[/\\]/).filter(Boolean).at(-1) ?? state.bundle
  if (state.executable) return state.executable
  return null
}
