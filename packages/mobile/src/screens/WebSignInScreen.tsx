import { useEffect, useState } from 'react'
import { ActivityIndicator, Alert, StyleSheet, Text, TextInput, View } from 'react-native'
import { useIsFocused } from '@react-navigation/native'
import { Globe } from 'lucide-react-native'
import type { WebScanRequest } from '@antumi/protocol'
import { QrScanner } from '../components/qr-scanner'
import { Button, Card, Screen, confirmTap } from '../components/ui'
import { t } from '../i18n'
import { pop, push } from '../navigation'
import { requestFailure } from '../request-failure'
import { answerWebScan, openComputer, useSession, webScanRequest } from '../session'
import { computerLabel, type Computer } from '../storage'
import { mono, radius, space, type, useTheme } from '../theme'
import { readWebScan, webScanComputer, webScanStage, type WebScan } from '../web-sign-in'

// Lets a browser in that shows a code on its sign-in page: read or type the code, see which browser
// it is, then allow it or not (docs/WEB.md, 扫码登录).
export function WebSignInScreen({ link }: { link?: string }) {
  const [scan, setScan] = useState<WebScan | null>(() => link ? readWebScan(link) : null)
  return (
    <Screen title={t('webSignIn')} onBack={() => pop()}>
      {scan ? <Ask scan={scan} onAgain={() => setScan(null)} /> : <Read onRead={setScan} />}
    </Screen>
  )
}

function Read({ onRead }: { onRead: (scan: WebScan) => void }) {
  const theme = useTheme()
  const [digits, setDigits] = useState('')
  const [wrong, setWrong] = useState(false)
  const focused = useIsFocused()
  const locked = useSession((s) => s.locked)
  const read = (text: string) => {
    const scan = readWebScan(text)
    setWrong(!scan)
    if (scan) {
      confirmTap()
      onRead(scan)
    }
  }
  // The keyboard covers what is below the box, so the last digit goes on by itself.
  const typed = (text: string) => {
    setDigits(text)
    const scan = readWebScan(text)
    if (scan) onRead(scan)
  }
  return (
    <>
      <Text style={[type.secondary, { color: theme.textMuted }]}>{t('webSignInHint')}</Text>
      <QrScanner active={focused && !locked} onScan={read} />
      {wrong ? <Text style={[type.secondary, styles.centered, { color: theme.danger }]}>{t('webSignInWrongCode')}</Text> : null}
      <Text style={[type.caption, styles.centered, { color: theme.text3 }]}>{t('webSignInOrType')}</Text>
      <TextInput
        style={[styles.digits, { color: theme.text, backgroundColor: theme.surface, borderColor: theme.border }]}
        accessibilityLabel={t('webSignInDigits')} placeholder="0000 0000" placeholderTextColor={theme.text3}
        value={digits} onChangeText={typed} keyboardType="number-pad" maxLength={9}
      />
    </>
  )
}

function Ask({ scan, onAgain }: { scan: WebScan; onAgain: () => void }) {
  const computer = useSession((s) => webScanComputer(scan, s.computers, s.current))
  const key = computer?.key
  // The page may be on another paired computer than the one the phone shows.
  useEffect(() => { if (key) openComputer(key) }, [key])
  if (!computer) {
    return <Problem text={scan.computer ? t('webSignInNotPaired') : t('webSignInNoComputer')} action={t('pairNewComputer')} onAction={() => { pop(); push({ name: 'pair' }) }} />
  }
  return <AskComputer computer={computer} code={scan.code} onAgain={onAgain} />
}

function AskComputer({ computer, code, onAgain }: { computer: Computer; code: string; onAgain: () => void }) {
  const theme = useTheme()
  const current = useSession((s) => s.current === computer.key)
  const status = useSession((s) => s.status)
  const welcome = useSession((s) => s.welcome)
  const [request, setRequest] = useState<WebScanRequest | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState<'allow' | 'refuse' | null>(null)
  const name = computerLabel(computer)
  const stage = current ? webScanStage({ status, access: welcome?.access ?? computer.access, features: welcome?.features ?? null }) : 'connecting'

  useEffect(() => {
    if (stage !== 'ready' || request) return
    let live = true
    webScanRequest(code).then((found) => { if (live) setRequest(found) }, (error: unknown) => { if (live) setFailed(requestFailure(error)) })
    return () => { live = false }
  }, [stage, code])

  const answer = async (allow: boolean) => {
    confirmTap()
    setBusy(allow ? 'allow' : 'refuse')
    try {
      await answerWebScan(code, allow)
      pop()
      if (allow) Alert.alert(t('webSignIn'), t('webSignInDone'))
    } catch (error) {
      setBusy(null)
      setFailed(requestFailure(error))
    }
  }

  if (failed) return <Problem text={failed} action={t('webSignInAgain')} onAction={onAgain} />
  if (stage === 'view-only') return <Problem text={t('webSignInViewOnly', { name })} />
  if (stage === 'old-core') return <Problem text={t('webSignInOldCore', { name })} />
  if (stage === 'offline') return <Problem text={t('webSignInOffline', { name })} action={t('webSignInRetry')} onAction={() => openComputer(computer.key)} />
  if (!request) {
    return (
      <Card style={styles.card}>
        <ActivityIndicator color={theme.textMuted} />
        <Text style={[type.secondary, styles.centered, { color: theme.textMuted }]}>{t('webSignInConnecting', { name })}</Text>
      </Card>
    )
  }
  const facts = [[t('webSignInBrowser'), request.name], [t('webSignInAddress'), request.origin], [t('webSignInComputer'), name]] as const
  return (
    <>
      <Card style={styles.card}>
        <View style={[styles.icon, { backgroundColor: theme.accentSoft }]}><Globe size={26} color={theme.accent} /></View>
        <Text style={[type.title, styles.centered, { color: theme.text }]}>{t('webSignInAsk')}</Text>
        <View style={styles.facts}>
          {facts.map(([label, value]) => (
            <View key={label} style={styles.fact}>
              <Text style={[type.secondary, { color: theme.textMuted }]}>{label}</Text>
              <Text style={[type.secondary, styles.value, { color: theme.text }]}>{value}</Text>
            </View>
          ))}
        </View>
        <Text style={[type.secondary, { color: theme.textMuted }]}>{t('webSignInWarning')}</Text>
      </Card>
      <Button label={t('webSignInAllow')} kind="primary" wide busy={busy === 'allow'} disabled={busy !== null} onPress={() => void answer(true)} />
      <Button label={t('webSignInRefuse')} wide busy={busy === 'refuse'} disabled={busy !== null} onPress={() => void answer(false)} />
    </>
  )
}

function Problem({ text, action, onAction }: { text: string; action?: string; onAction?: () => void }) {
  const theme = useTheme()
  return (
    <>
      <Card style={styles.card}><Text style={[type.secondary, styles.centered, { color: theme.text }]}>{text}</Text></Card>
      {action && onAction ? <Button label={action} wide onPress={onAction} /> : null}
    </>
  )
}

const styles = StyleSheet.create({
  centered: { textAlign: 'center' },
  card: { alignItems: 'center', paddingVertical: space.xxl, gap: space.lg },
  icon: { width: 56, height: 56, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  digits: { fontFamily: mono, fontSize: 24, letterSpacing: 2, textAlign: 'center', paddingVertical: space.md, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth },
  facts: { alignSelf: 'stretch', gap: space.sm },
  fact: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md },
  value: { flex: 1, textAlign: 'right' }
})
