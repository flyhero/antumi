import { StyleSheet } from 'react-native'
import { QrCode, Settings } from 'lucide-react-native'
import { ComputerList, openPairedComputer } from '../components/computers'
import { UpdateBanner } from '../components/update-banner'
import { Button, EmptyState, IconButton, Screen } from '../components/ui'
import { t } from '../i18n'
import { push, reset } from '../navigation'
import { useSession } from '../session'

// Shown while no computer is picked: pairing the first one, or picking one of those paired. A
// computer picked opens the home screen in its place, so nothing is left under it.
export function ComputersScreen() {
  const computers = useSession((s) => s.computers)
  const settingsButton = <IconButton icon={Settings} label={t('settings')} onPress={() => push({ name: 'settings', app: true })} />
  if (computers.length === 0) {
    return (
      <Screen large title={t('appName')} actions={settingsButton}>
        <EmptyState
          icon={QrCode}
          image={require('../../assets/icon.png')}
          title={t('connectTitle')}
          body={t('noComputers')}
          action={<Button label={t('scanToPair')} kind="primary" icon={QrCode} onPress={() => push({ name: 'pair' })} style={styles.cta} />}
        />
      </Screen>
    )
  }
  return (
    <Screen large title={t('computers')} actions={settingsButton}>
      <UpdateBanner />
      <ComputerList onPair={() => push({ name: 'pair' })} onPick={(computer) => {
        if (openPairedComputer(computer)) reset({ name: 'conversations' })
      }} />
    </Screen>
  )
}

const styles = StyleSheet.create({
  cta: { marginTop: 8, alignSelf: 'stretch' }
})
