import { useMemo } from 'react'
import type { HostKey } from '../../shared/backend-location'
import type { DanmakuModel, DanmakuPreferences } from './danmaku-preferences'
import { setHostPreference, useHostPreferences } from './host-preferences'
import { setPreference, usePreferences } from './preferences'

// How danmaku look, which is this computer's, with the model that writes them on one host.
export type DanmakuSettings = DanmakuPreferences & DanmakuModel

export function danmakuSettings(host: HostKey): DanmakuSettings {
  return { ...usePreferences.getState().danmaku, ...useHostPreferences.of(host).getState().danmakuModel }
}

export function useDanmakuSettings(): DanmakuSettings {
  const look = usePreferences((s) => s.danmaku)
  const model = useHostPreferences((s) => s.danmakuModel)
  return useMemo(() => ({ ...look, ...model }), [look, model])
}

export function changeDanmaku(host: HostKey, { agent, providerId, model, ...look }: Partial<DanmakuSettings>): void {
  if (Object.keys(look).length > 0) setPreference('danmaku', { ...usePreferences.getState().danmaku, ...look })
  if (agent === undefined && providerId === undefined && model === undefined) return
  const now = useHostPreferences.of(host).getState().danmakuModel
  setHostPreference(host, 'danmakuModel', { agent: agent === undefined ? now.agent : agent, providerId: providerId === undefined ? now.providerId : providerId, model: model ?? now.model })
}
