import { AboutGroup, AppearanceGroup, ContextGroup, NotificationGroup, SecurityGroup } from '../components/settings-groups'
import { Screen } from '../components/ui'
import { t } from '../i18n'
import { pop } from '../navigation'

// Settings reached before any computer is picked: the phone's own, and about the app.
export function SettingsScreen() {
  return (
    <Screen large title={t('settings')} onBack={() => pop()} linkBanner={false}>
      <NotificationGroup computer={null} />
      <AppearanceGroup />
      <ContextGroup />
      <SecurityGroup />
      <AboutGroup />
    </Screen>
  )
}
