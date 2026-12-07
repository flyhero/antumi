import { useState } from 'react'
import { Alert, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Laptop, Plus, QrCode, Settings, Terminal } from 'lucide-react-native'
import { Dialog } from '../components/dialog'
import { QuotaCards, useNow } from '../components/quota'
import { SwipeActions } from '../components/swipe-actions'
import { TopRightMenu } from '../components/top-right-menu'
import { UpdateBanner } from '../components/update-banner'
import { Button, EmptyState, IconButton, ListGroup, ListRow, Muted, Screen, SectionLabel } from '../components/ui'
import { ago, t } from '../i18n'
import { push } from '../navigation'
import { quotaProviders } from '../quota-text'
import { connect, forget, renameComputer, useSession } from '../session'
import { computerLabel, type Computer } from '../storage'
import { radius, space, type, useTheme } from '../theme'

function ComputerIcon({ online }: { online: boolean }) {
  const theme = useTheme()
  return (
    <View style={[styles.icon, { backgroundColor: online ? theme.accentSoft : theme.raised }]}>
      <Laptop size={20} color={online ? theme.accent : theme.textMuted} strokeWidth={1.8} />
    </View>
  )
}

export function ComputersScreen() {
  const theme = useTheme()
  const computers = useSession((s) => s.computers)
  const current = useSession((s) => s.current)
  const status = useSession((s) => s.status)
  const usage = useSession((s) => s.usage)
  const providers = quotaProviders(useSession((s) => s.providers))
  const now = useNow()
  const insets = useSafeAreaInsets()
  const [adding, setAdding] = useState(false)
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<Computer | null>(null)
  const [renameText, setRenameText] = useState('')
  const connected = computers.find((computer) => computer.key === current)
  const settingsButton = <IconButton icon={Settings} label={t('settings')} onPress={() => push({ name: 'settings', app: true })} />
  // The one place a computer is added; another way to add one becomes another row here.
  const addButton = <IconButton icon={Plus} label={t('addComputer')} onPress={() => setAdding(true)} />
  const addMenu = (
    <TopRightMenu visible={adding} top={insets.top + 60} onClose={() => setAdding(false)}
      items={[
        { label: t('scanToPair'), icon: QrCode, onPress: () => push({ name: 'pair' }) },
        { label: t('addViaSsh'), icon: Terminal, onPress: () => push({ name: 'sshPair' }) }
      ]} />
  )
  const remove = (computer: Computer) => {
    Alert.alert(t('deleteComputer'), t('deleteComputerConfirm', { name: computerLabel(computer) }), [
      { text: t('back'), style: 'cancel' },
      { text: t('deleteComputer'), style: 'destructive', onPress: () => { void forget(computer.key) } }
    ])
  }
  const renameDialog = renaming ? (
    <Dialog title={t('renameComputer')} onClose={() => setRenaming(null)}>
      <TextInput value={renameText} onChangeText={setRenameText} autoFocus
        style={[type.body, styles.rename, { color: theme.text, backgroundColor: theme.sunken }]}
        placeholder={renaming.name} placeholderTextColor={theme.text3} />
      <Muted>{t('renameComputerHint')}</Muted>
      <View style={styles.dialogActions}>
        <Button label={t('back')} onPress={() => setRenaming(null)} style={styles.dialogButton} />
        <Button label={t('save')} kind="primary" disabled={!renameText.trim()} style={styles.dialogButton} onPress={() => {
          const target = renaming
          setRenaming(null)
          void renameComputer(target.key, renameText)
        }} />
      </View>
    </Dialog>
  ) : null
  if (computers.length === 0) {
    return (
      <>
        <Screen large title={t('appName')} actions={<>{settingsButton}{addButton}</>}>
          <EmptyState
            icon={QrCode}
            image={require('../../assets/icon.png')}
            title={t('connectTitle')}
            body={t('noComputers')}
            action={(
              <View style={styles.actions}>
                <Button label={t('scanToPair')} kind="primary" icon={QrCode} onPress={() => push({ name: 'pair' })} style={styles.cta} />
                <Button label={t('addViaSsh')} icon={Terminal} onPress={() => push({ name: 'sshPair' })} style={styles.cta} />
              </View>
            )}
          />
        </Screen>
        {addMenu}
      </>
    )
  }
  return (
    <>
      <Screen large title={t('computers')} actions={<>{settingsButton}{addButton}</>}>
        <UpdateBanner />
        <ListGroup>
          {computers.map((computer) => {
            const live = computer.key === current ? status : computer.paused
            const detail = live === 'online' ? t('online') : live === 'connecting' ? t('connecting') : live === 'revoked' ? t('revoked') : live === 'disconnected' ? t('disconnected')
              : computer.lastOnlineAt ? t('offlineSince', { when: ago(computer.lastOnlineAt) }) : t('offline')
            return (
              <SwipeActions key={computer.key} open={openKey === computer.key}
                onOpenChange={(open) => setOpenKey(open ? computer.key : (openKey === computer.key ? null : openKey))}
                actions={[
                  { label: t('renameComputer'), onPress: () => { setRenameText(computerLabel(computer)); setRenaming(computer) } },
                  { label: t('deleteComputer'), tone: 'danger', onPress: () => remove(computer) }
                ]}>
                <ListRow
                  leading={<ComputerIcon online={live === 'online'} />}
                  title={computerLabel(computer)}
                  subtitle={detail}
                  subtitleTone={live === 'revoked' ? 'danger' : 'muted'}
                  trailing={<Text style={[type.caption, { color: theme.text3 }]}>{computer.access === 'operate' ? t('accessOperate') : t('accessView')}</Text>}
                  onPress={() => {
                    setOpenKey(null)
                    if (live === 'revoked') { push({ name: 'pair' }); return }
                    if (computer.key !== current || status !== 'online') void connect(computer.key)
                    push({ name: 'conversations' })
                  }}
                />
              </SwipeActions>
            )
          })}
        </ListGroup>
        {connected && (providers.length > 0 || usage?.some((each) => each.status !== 'signed-out' && each.windows.length > 0)) ? (
          <View style={styles.quota}>
            <SectionLabel title={computers.length > 1 ? t('quotaOn', { name: connected.name }) : t('quota')} />
            <QuotaCards usage={usage} now={now} providers={providers} />
          </View>
        ) : null}
      </Screen>
      {addMenu}
      {renameDialog}
    </>
  )
}

const styles = StyleSheet.create({
  icon: { width: 40, height: 40, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center' },
  cta: { marginTop: 8, alignSelf: 'stretch' },
  actions: { alignSelf: 'stretch', gap: 2 },
  quota: { gap: space.sm },
  rename: { borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm, minHeight: 44 },
  dialogActions: { flexDirection: 'row', gap: space.sm },
  dialogButton: { flex: 1 }
})
