import { useEffect } from 'react'
import { create } from 'zustand'
import type { VoiceMeterSnapshot } from './voice-controller'
import type { VoiceInputHandle } from './use-voice-input'

// What the user sounds like while they dictate, for what moves with their voice outside the composer.
export type DictationMeter = { read: () => VoiceMeterSnapshot; frame: () => Float32Array | null; subscribe: (listener: () => void) => () => void }

// By conversation, only while its composer listens.
const useDictations = create<Record<string, DictationMeter>>()(() => ({}))

export function useDictationMeter(conversationId: string): DictationMeter | null {
  return useDictations((state) => state[conversationId]) ?? null
}

export function useShareDictation(conversationId: string, { snapshot, getMeter, getFrame, subscribeMeter }: VoiceInputHandle): void {
  const listening = snapshot.phase === 'listening'
  useEffect(() => {
    if (!listening) return
    const meter: DictationMeter = { read: getMeter, frame: getFrame, subscribe: subscribeMeter }
    useDictations.setState({ [conversationId]: meter })
    return () => {
      const { [conversationId]: shared, ...others } = useDictations.getState()
      if (shared === meter) useDictations.setState(others, true)
    }
  }, [conversationId, listening, getMeter, getFrame, subscribeMeter])
}
