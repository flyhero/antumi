import type { ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { ChevronLeft, type LucideIcon } from 'lucide-react-native'
import { t } from '../i18n'
import { pop } from '../navigation'
import { bars, radius, space, useTheme } from '../theme'
import { tap } from './ui'

const BAR_BUTTON = 44

function BarButton({ icon: Icon, label, onPress, size = 20 }: { icon: LucideIcon; label: string; onPress: () => void; size?: number }) {
  const theme = useTheme()
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => { tap(); onPress() }}
      style={({ pressed }) => [styles.barButton, { backgroundColor: pressed ? theme.press : 'transparent' }]}>
      <Icon size={size} color={theme.text} strokeWidth={1.9} />
    </Pressable>
  )
}

// Back, the title over a line about it, and the chat's own actions; the sides kept as wide as
// each other so the title stays centred.
export function ChatBar({ title, subtitle, actions }: { title: string; subtitle: ReactNode; actions: { icon: LucideIcon; label: string; onPress: () => void }[] }) {
  const theme = useTheme()
  const side = Math.max(1, actions.length) * BAR_BUTTON
  return (
    <View style={styles.bar}>
      <View style={[styles.barSide, { width: side }]}><BarButton icon={ChevronLeft} size={24} label={t('back')} onPress={() => pop()} /></View>
      <View style={styles.barTitle}>
        <Text style={[styles.barTitleText, { color: theme.text }]} numberOfLines={1}>{title}</Text>
        {subtitle}
      </View>
      <View style={[styles.barSide, styles.barRight, { width: side }]}>
        {actions.map((action) => <BarButton key={action.label} {...action} />)}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  bar: { height: bars.nav, flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.sm, gap: space.xs },
  barSide: { flexDirection: 'row', alignItems: 'center' },
  barRight: { justifyContent: 'flex-end' },
  barButton: { width: BAR_BUTTON, height: BAR_BUTTON, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  barTitle: { flex: 1, minWidth: 0, alignItems: 'center', paddingHorizontal: space.xs },
  barTitleText: { fontSize: 15, lineHeight: 20, fontWeight: '600', textAlign: 'center' }
})
