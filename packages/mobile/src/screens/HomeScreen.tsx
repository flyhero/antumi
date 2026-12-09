import { useEffect, type ReactNode } from 'react'
import { BackHandler, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useIsFocused } from '@react-navigation/native'
import { TabBar } from '../components/tab-bar'
import { NoticeToast } from '../components/ui'
import { NEEDS_YOU_HEIGHT, NeedsYouBar } from '../components/waiting'
import { HOME_TABS, selectTab, useHomeTabs, type HomeTab } from '../home-tabs'
import { useSession } from '../session'
import { bars, space, useTheme } from '../theme'
import { AgentsScreen } from './AgentsScreen'
import { ConversationsScreen } from './ConversationsScreen'
import { MeScreen } from './MeScreen'
import { TasksScreen } from './TasksScreen'

const SCREENS: Record<HomeTab, () => ReactNode> = {
  conversations: () => <ConversationsScreen />,
  tasks: () => <TasksScreen />,
  agents: () => <AgentsScreen />,
  me: () => <MeScreen />
}

// The bottom of the stack while a computer is picked: the four tabs over the tab bar. A tab stays
// mounted once visited, hidden while another is picked, so its scroll and search survive.
export function HomeScreen() {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const tab = useHomeTabs((s) => s.tab)
  const visited = useHomeTabs((s) => s.visited)
  const focused = useIsFocused()
  // Back from another tab returns to conversations first; from there it leaves the app.
  useEffect(() => {
    if (!focused) return
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (useSession.getState().locked || useHomeTabs.getState().tab === 'conversations') return false
      selectTab('conversations')
      return true
    })
    return () => back.remove()
  }, [focused])
  return (
    <View style={[styles.fill, { backgroundColor: theme.bg }]}>
      <View style={styles.fill}>
        {HOME_TABS.filter((each) => visited.includes(each)).map((each) => (
          <View key={each} style={[styles.fill, each !== tab && styles.hidden]}>{SCREENS[each]()}</View>
        ))}
        {/* The conversation list puts what waits first on its own. */}
        {tab !== 'conversations' ? <NeedsYouBar bottom={space.sm} /> : null}
      </View>
      <TabBar />
      <NoticeToast bottom={bars.tab + insets.bottom + NEEDS_YOU_HEIGHT + space.lg} />
    </View>
  )
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  hidden: { display: 'none' }
})
