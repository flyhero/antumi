import { lazy, Suspense } from 'react'
import { useFrontHost } from '../front-host'
import { HostScope } from '../host-scope'
import { useWindow } from '../window-store'
import { usePreferences } from '../preferences'

const ActiveDanmaku = lazy(() => import('./ActiveDanmaku').then((module) => ({ default: module.ActiveDanmaku })))

// Mounts nothing while danmaku is off or the setup guide runs. Settings only hides it: unmounted,
// it would forget where every task stood and miss what finished meanwhile.
export function AppDanmaku() {
  // The host whose model writes them; they tell of every host.
  const host = useFrontHost()
  const enabled = usePreferences((s) => s.danmaku.enabled)
  const settingsOpen = useWindow((s) => s.settingsOpen)
  const guiding = usePreferences((s) => s.setup.status === 'active')
  if (!enabled || guiding) return null
  return (
    <Suspense fallback={null}>
      <HostScope host={host}><ActiveDanmaku settingsOpen={settingsOpen} /></HostScope>
    </Suspense>
  )
}
