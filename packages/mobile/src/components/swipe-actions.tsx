import { useEffect, useRef, type ReactNode } from 'react'
import { Animated, PanResponder, Pressable, StyleSheet, Text, View } from 'react-native'
import { type, useTheme } from '../theme'

export type SwipeAction = { label: string; tone?: 'danger' | 'neutral'; onPress: () => void }

const ACTION_WIDTH = 76
// A spring with no overshoot: the row settles exactly on the actions or back on the card.
const SETTLE = { bounciness: 0, speed: 20, useNativeDriver: true } as const

// A row that slides left to reveal its actions, as a chat list does. Only one row is open at a
// time; `open` is the parent's record of which one, so another swipe closes this one.
export function SwipeActions({ actions, open, onOpenChange, children }: {
  actions: readonly SwipeAction[]
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}) {
  const theme = useTheme()
  const width = actions.length * ACTION_WIDTH
  const translate = useRef(new Animated.Value(0)).current
  const opened = useRef(open)
  opened.current = open
  const change = useRef(onOpenChange)
  change.current = onOpenChange

  const settle = (toOpen: boolean) => {
    Animated.spring(translate, { toValue: toOpen ? -width : 0, ...SETTLE }).start()
    change.current(toOpen)
  }
  useEffect(() => {
    if (!open) Animated.spring(translate, { toValue: 0, ...SETTLE }).start()
  }, [open, translate, width])

  const responder = useRef(PanResponder.create({
    // Horizontal movement only: the list keeps its vertical scroll and its rows their taps.
    onMoveShouldSetPanResponder: (_, { dx, dy }) =>
      Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 2 && (dx < 0 || opened.current),
    onPanResponderMove: (_, { dx }) => {
      const start = opened.current ? -width : 0
      translate.setValue(Math.max(-width, Math.min(0, start + dx)))
    },
    onPanResponderRelease: (_, { dx }) => {
      const start = opened.current ? -width : 0
      settle(start + dx < -width / 2)
    },
    onPanResponderTerminate: () => settle(opened.current)
  })).current

  return (
    <View style={styles.container}>
      <View style={[styles.actions, { width }]}>
        {actions.map((action) => (
          <Pressable key={action.label} onPress={() => { settle(false); action.onPress() }}
            style={({ pressed }) => [styles.action, {
              width: ACTION_WIDTH,
              backgroundColor: action.tone === 'danger' ? theme.danger : theme.raised,
              opacity: pressed ? 0.75 : 1
            }]}>
            <Text style={[type.caption, styles.label, { color: action.tone === 'danger' ? '#FFFFFF' : theme.text }]}>{action.label}</Text>
          </Pressable>
        ))}
      </View>
      <Animated.View style={{ backgroundColor: theme.surface, transform: [{ translateX: translate }] }} {...responder.panHandlers}>
        {children}
      </Animated.View>
    </View>
  )
}

const styles = StyleSheet.create({
  container: { overflow: 'hidden' },
  actions: { position: 'absolute', top: 0, bottom: 0, right: 0, flexDirection: 'row' },
  action: { alignItems: 'center', justifyContent: 'center' },
  label: { fontWeight: '600' }
})
