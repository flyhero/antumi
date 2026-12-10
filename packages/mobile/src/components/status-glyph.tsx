import { memo, useEffect } from 'react'
import Animated, { Easing, cancelAnimation, useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated'
import Svg, { Circle, Path } from 'react-native-svg'
import type { ConversationStatus } from '../conversation-rows'
import { useTheme, type Theme } from '../theme'

// A conversation's state as a small mark: a question for waiting, a turning ring for running, a dot
// for done, an exclamation for failed, a hollow ring for idle.

export function statusColor(theme: Theme, status: ConversationStatus): string {
  return status === 'waiting' ? theme.waiting : status === 'running' ? theme.running : status === 'done' ? theme.success : status === 'failed' ? theme.danger : theme.text3
}

// animate: false holds the running ring still, as reduced motion does, e.g. on a tab not shown.
export const StatusGlyph = memo(function StatusGlyph({ status, size = 12, animate = true }: { status: ConversationStatus; size?: number; animate?: boolean }) {
  const theme = useTheme()
  const color = statusColor(theme, status)
  if (status === 'running') return <Spinner color={color} size={size} animate={animate} />
  return (
    <Svg width={size} height={size} viewBox="0 0 12 12">
      {status === 'waiting' ? (
        <>
          <Circle cx={6} cy={6} r={6} fill={color} />
          <Path d="M4.55 4.7a1.5 1.5 0 1 1 2.05 1.38c-.36.15-.6.42-.6.82v.25" fill="none" stroke={theme.onStatus} strokeWidth={1.3} strokeLinecap="round" />
          <Circle cx={6} cy={9} r={0.8} fill={theme.onStatus} />
        </>
      ) : status === 'failed' ? (
        <>
          <Circle cx={6} cy={6} r={6} fill={color} />
          <Path d="M6 3.1v3.6" fill="none" stroke={theme.onStatus} strokeWidth={1.4} strokeLinecap="round" />
          <Circle cx={6} cy={8.9} r={0.8} fill={theme.onStatus} />
        </>
      ) : status === 'done' ? (
        <Circle cx={6} cy={6} r={4} fill={color} />
      ) : (
        <Circle cx={6} cy={6} r={4.4} fill="none" stroke={color} strokeWidth={1.5} />
      )}
    </Svg>
  )
})

function Spinner({ color, size, animate }: { color: string; size: number; animate: boolean }) {
  const reduced = useReducedMotion()
  const turn = useSharedValue(0)
  const moving = animate && !reduced
  useEffect(() => {
    if (!moving) return
    turn.value = withRepeat(withTiming(360, { duration: 2400, easing: Easing.linear }), -1)
    return () => cancelAnimation(turn)
  }, [moving, turn])
  const spin = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }))
  return (
    <Animated.View style={[{ width: size, height: size }, spin]}>
      <Svg width={size} height={size} viewBox="0 0 12 12">
        <Circle cx={6} cy={6} r={4.8} fill="none" stroke={color} strokeWidth={1.8} opacity={0.25} />
        <Path d="M6 1.2a4.8 4.8 0 0 1 4.8 4.8" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
      </Svg>
    </Animated.View>
  )
}
