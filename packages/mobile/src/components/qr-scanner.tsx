import { StyleSheet, Text, View } from 'react-native'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { Camera } from 'lucide-react-native'
import { t } from '../i18n'
import { radius, space, type, useTheme } from '../theme'
import { Button } from './ui'

// The camera reading a QR code, or asking to be let at it. `active`: only while its screen is seen.
export function QrScanner({ active, busy = false, onScan }: { active: boolean; busy?: boolean; onScan: (text: string) => void }) {
  const theme = useTheme()
  const [permission, requestPermission] = useCameraPermissions()
  return (
    <View style={[styles.camera, { backgroundColor: theme.raised }]}>
      {active && permission?.granted ? (
        <>
          <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={busy ? undefined : ({ data }) => onScan(data)} />
          <View style={styles.frame} pointerEvents="none">
            {(['tl', 'tr', 'bl', 'br'] as const).map((corner) => <View key={corner} style={[styles.corner, styles[corner]]} />)}
          </View>
        </>
      ) : (
        <View style={styles.cameraOff}>
          {active ? (
            <>
              <Camera size={30} color={theme.textMuted} strokeWidth={1.6} />
              <Text style={[type.secondary, styles.centered, { color: theme.textMuted }]}>{permission && !permission.canAskAgain ? t('cameraDenied') : t('cameraNeeded')}</Text>
              <Button label={t('allowCamera')} onPress={() => void requestPermission()} />
            </>
          ) : null}
        </View>
      )}
    </View>
  )
}

const CORNER = 28
const styles = StyleSheet.create({
  centered: { textAlign: 'center' },
  camera: { height: 320, borderRadius: radius.xl, overflow: 'hidden' },
  cameraOff: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: space.md, padding: space.xxl },
  frame: { position: 'absolute', top: 48, left: 48, right: 48, bottom: 48 },
  corner: { position: 'absolute', width: CORNER, height: CORNER, borderColor: '#FFFFFF' },
  tl: { top: 0, left: 0, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 10 },
  tr: { top: 0, right: 0, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 10 },
  bl: { bottom: 0, left: 0, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 10 },
  br: { bottom: 0, right: 0, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 10 }
})
