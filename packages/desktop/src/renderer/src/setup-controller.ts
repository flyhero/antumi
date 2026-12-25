import { useEffect } from 'react'
import { useCore, useHostKey } from './core-store'
import { useWindow } from './window-store'
import { startFeatureTourIfNew } from './feature-tour-controller'
import { setPreference, usePreferences } from './preferences'
import { initialSetupStatus, type SetupProgress } from './setup-progress'
import { coreOf } from './hosts'

export function updateSetup(change: Partial<SetupProgress>): void {
  setPreference('setup', { ...usePreferences.getState().setup, ...change })
}

export function openSetup(): void {
  useWindow.setState({ guideOpen: false })
  const previous = usePreferences.getState().setup
  updateSetup({ status: 'active', ...(previous.status === 'complete' ? { sourceChoice: 'pending', sessionChoice: 'pending', confirmed: null } : {}) })
}

export function useFirstRunSetup(): void {
  const host = useHostKey()
  const connected = useCore((state) => state.connection === 'connected')
  const environment = useCore((state) => state.environment)
  const sources = useCore((state) => state.sources)
  useEffect(() => {
    const { setup, guideSeen } = usePreferences.getState()
    if (!connected || !environment || sources === null || setup.status !== 'new') return
    const state = coreOf(host).getState()
    const hasWork = Object.keys(state.tasks).length > 0 || Object.keys(state.conversations).length > 0
    const status = initialSetupStatus(guideSeen, hasWork)
    updateSetup({ status })
    setPreference('guideSeen', true)
    // Whoever is new sees what is where first: the check's card waits for the tour to end.
    startFeatureTourIfNew(host, status, usePreferences.getState().featureTourSeen)
  }, [connected, environment, sources, host])
}
