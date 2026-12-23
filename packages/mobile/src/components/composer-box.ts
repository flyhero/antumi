import { StyleSheet } from 'react-native'
import { radius, space } from '../theme'

// How a composer sits over the chat, the same in a conversation and a group chat: a one-line pill
// while idle, a box with a row of actions once in use.

export const composerBox = StyleSheet.create({
  composerWrap: { paddingHorizontal: space.md, paddingTop: 6 },
  pill: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: 6, borderRadius: radius.floating, borderWidth: StyleSheet.hairlineWidth },
  box: { borderRadius: radius.floating, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.md, paddingTop: 10, paddingBottom: space.sm, gap: space.sm },
  pillInput: { flex: 1, maxHeight: 120, paddingHorizontal: 0, paddingVertical: space.sm },
  input: { maxHeight: 150, paddingHorizontal: space.xs, paddingVertical: 0 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginLeft: -6 },
  round: { width: 36, height: 36, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' }
})
