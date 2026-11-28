import { requireOptionalNativeModule, type NativeModule } from 'expo'
import { Platform } from 'react-native'
import { t } from './i18n'

type ServiceEvent = { owner: number; type: 'started' | 'failed' | 'stopped' | 'network' }
type Events = {
  timer: (event: { id: number }) => void
  connectionService: (event: ServiceEvent) => void
}

declare class AntumiAndroidModule extends NativeModule<Events> {
  scheduleTimer(id: number, delay: number): void
  cancelTimer(id: number): void
  startConnection(owner: number, channel: string, title: string, body: string): Promise<boolean>
  stopConnection(owner: number): Promise<void>
}

const native = Platform.OS === 'android' ? requireOptionalNativeModule<AntumiAndroidModule>('AntumiAndroid') : null
const timers = new Map<number, () => void>()
let nextTimer = 0
native?.addListener('timer', ({ id }) => {
  const callback = timers.get(id)
  timers.delete(id)
  callback?.()
})

// RN's JavaTimerManager pauses when the Activity leaves the foreground.
export function scheduleLink(callback: () => void, delay: number): () => void {
  if (!native) {
    const timeout = setTimeout(callback, delay)
    return () => clearTimeout(timeout)
  }
  const id = ++nextTimer
  timers.set(id, callback)
  native.scheduleTimer(id, delay)
  return () => { if (timers.delete(id)) native.cancelTimer(id) }
}

export const backgroundService = {
  available: native !== null,
  start: (owner: number) => native?.startConnection(owner, t('backgroundConnection'), t('appName'), t('backgroundServiceBody')) ?? Promise.resolve(false),
  stop: (owner: number) => { void native?.stopConnection(owner).catch(() => {}) },
  listen: (onEvent: (event: ServiceEvent) => void) => native?.addListener('connectionService', onEvent)
}
