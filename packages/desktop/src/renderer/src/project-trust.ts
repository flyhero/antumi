import type { ProjectConfigInfo } from '@antumi/protocol'
import { createPerHostStore } from './per-host-store'
import type { HostKey } from '../../shared/backend-location'

// The project whose setup and check the user is asked to allow, and where their answer goes.
type Asking = { info: ProjectConfigInfo; canSkip: boolean; answer(allowed: boolean | 'skip'): void }

export const useProjectTrust = createPerHostStore<{ asking: Asking | null }>(() => ({ asking: null }))

// Resolves with the user's answer; a second question on a host while one is open there declines the first.
export function askProjectTrust(host: HostKey | null, info: ProjectConfigInfo, canSkip = false): Promise<boolean | 'skip'> {
  if (host === null) return Promise.resolve(false)
  useProjectTrust.of(host).getState().asking?.answer(false)
  return new Promise((resolve) => {
    const asking: Asking = {
      info, canSkip,
      answer: (allowed) => {
        if (useProjectTrust.of(host).getState().asking === asking) useProjectTrust.of(host).setState({ asking: null })
        resolve(allowed)
      }
    }
    useProjectTrust.of(host).setState({ asking })
  })
}
