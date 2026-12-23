import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { StyleSheet, Text, TextInput, View } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { useIsFocused } from '@react-navigation/native'
import { ClipboardPaste, ShieldCheck } from 'lucide-react-native'
import { decodePairingCode, decodeWebScanLink } from '@antumi/protocol'
import { QrScanner } from '../components/qr-scanner'
import { Button, Card, NetworkPermissionHelp, Screen, confirmTap } from '../components/ui'
import { t } from '../i18n'
import { pop, push, useNavigation, type Route } from '../navigation'
import { pair, useSession } from '../session'
import { mono, radius, space, type, useTheme } from '../theme'

function CodeBoxes({ code }: { code: string }) {
  const theme = useTheme()
  return (
    <View style={styles.boxes} accessibilityLabel={code.split('').join(' ')}>
      {code.split('').map((digit, index) => (
        <View key={index} style={[styles.box, index === 3 && styles.gap, { backgroundColor: theme.raised }]}>
          <Text style={[styles.digit, { color: theme.text }]}>{digit}</Text>
        </View>
      ))}
    </View>
  )
}

export function PairScreen({ route }: { route: Extract<Route, { name: 'pair' }> }) {
  const opened = route.link
  const theme = useTheme()
  const [link, setLink] = useState(opened ?? '')
  const [code, setCode] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [connectFailed, setConnectFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const focused = useIsFocused()
  const locked = useSession((s) => s.locked)
  const active = focused && !locked

  const start = async (text: string) => {
    if (pending.current) return
    if (!decodePairingCode(text)) {
      setError(t('notAPairingCode'))
      setConnectFailed(false)
      return
    }
    const attempt = new AbortController()
    pending.current = attempt
    confirmTap()
    setBusy(true)
    setError(null)
    setConnectFailed(false)
    const failed = await pair(text, setCode, route, attempt.signal)
    if (pending.current !== attempt || useNavigation.getState().stack.at(-1) !== route) return
    setBusy(false)
    pending.current = null
    if (failed) {
      setCode(null)
      setError(failed)
      setConnectFailed(true)
    }
  }

  // A web page's sign-in code read here opens where it belongs.
  const scanned = (text: string) => {
    if (decodeWebScanLink(text)) {
      pop()
      push({ name: 'webSignIn', link: text })
    } else void start(text)
  }

  useLayoutEffect(() => () => {
    pending.current?.abort()
    pending.current = null
    setBusy(false)
    setCode(null)
  }, [route, active])

  useEffect(() => {
    if (opened && active) void start(opened)
  }, [route, active])

  if (code) {
    return (
      <Screen title={t('pairTitle')} onBack={() => pop()}>
        <Card style={styles.codeCard}>
          <View style={[styles.shield, { backgroundColor: theme.accentSoft }]}><ShieldCheck size={26} color={theme.accent} /></View>
          <Text style={[type.title, styles.centered, { color: theme.text }]}>{t('confirmOnComputer')}</Text>
          <CodeBoxes code={code} />
          <Text style={[type.secondary, styles.centered, { color: theme.textMuted }]}>{t('confirmOnComputerHint')}</Text>
        </Card>
      </Screen>
    )
  }

  return (
    <Screen title={t('pairTitle')} onBack={() => pop()}>
      <Text style={[type.secondary, { color: theme.textMuted }]}>{t('scanHint')}</Text>
      <QrScanner active={active} busy={busy} onScan={scanned} />
      <View style={styles.or}>
        <View style={[styles.line, { backgroundColor: theme.border }]} />
        <Text style={[type.caption, { color: theme.text3 }]}>{t('orPaste')}</Text>
        <View style={[styles.line, { backgroundColor: theme.border }]} />
      </View>
      <View style={[styles.field, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        <TextInput
          style={[type.secondary, styles.fieldInput, { color: theme.text }]}
          placeholder={t('pasteLink')}
          placeholderTextColor={theme.text3}
          value={link}
          onChangeText={setLink}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Button label={t('paste')} icon={ClipboardPaste} kind="ghost" onPress={() => void Clipboard.getStringAsync().then(setLink)} style={styles.pasteButton} />
      </View>
      <Button label={t('pair')} kind="primary" wide busy={busy} disabled={!link.trim()} onPress={() => void start(link)} />
      {error ? <Text style={[type.secondary, styles.centered, { color: theme.danger }]}>{error}</Text> : null}
      {error && connectFailed ? <NetworkPermissionHelp wide /> : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  centered: { textAlign: 'center' },
  codeCard: { alignItems: 'center', paddingVertical: space.xxl, gap: space.lg },
  shield: { width: 56, height: 56, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  boxes: { flexDirection: 'row', gap: 6 },
  box: { width: 42, height: 54, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center' },
  gap: { marginLeft: space.md },
  digit: { fontFamily: mono, fontSize: 26, fontWeight: '700' },
  or: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  line: { flex: 1, height: StyleSheet.hairlineWidth },
  field: { flexDirection: 'row', alignItems: 'center', borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, paddingLeft: space.md },
  fieldInput: { flex: 1, paddingVertical: space.md },
  pasteButton: { minHeight: 44 }
})
