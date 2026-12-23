import { useEffect, useState } from 'react'
import { ActivityIndicator, StyleSheet, View } from 'react-native'
import { WebView, type WebViewProps } from 'react-native-webview'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { CircleAlert, RotateCw } from 'lucide-react-native'
import { Button, EmptyState, IconButton, Muted, Screen } from '../components/ui'
import { t } from '../i18n'
import { pop, type RootParamList } from '../navigation'
import { requestFailure } from '../request-failure'
import { readPreview } from '../session'
import { space, useTheme } from '../theme'

type Loaded = { page: { html: string; omitted: number } } | { error: string } | null

// The document core sends holds the page in a frame that can reach nothing (preview-bundle.ts); this
// refuses whatever would still leave it. Every address goes to `stays`: one the list left out, the
// library would hand to the system to open.
const ANY_ADDRESS = ['*']
const stays: WebViewProps['onShouldStartLoadWithRequest'] = ({ url }) => /^about:(?:blank|srcdoc)(?:#|$)/.test(url)
// Core takes WebRTC, which no policy stops, from the page itself; this from any frame the page adds.
// iOS only: on Android the library runs it in the top document alone.
const NO_WEBRTC = 'delete window.RTCPeerConnection;delete window.webkitRTCPeerConnection;true'

// A page or an SVG an agent showed, at full size.
export function PreviewScreen({ id, stageId, itemId, path, title }: RootParamList['preview']) {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const [round, setRound] = useState(0)
  const [loaded, setLoaded] = useState<Loaded>(null)
  useEffect(() => {
    const left = new AbortController()
    readPreview({ conversationId: id, stageId, itemId, path }, left.signal).then(
      (page) => { if (!left.signal.aborted) setLoaded({ page }) },
      (error) => { if (!left.signal.aborted) setLoaded({ error: requestFailure(error) }) }
    )
    return () => left.abort()
  }, [id, stageId, itemId, path, round])
  const reload = () => { setLoaded(null); setRound((count) => count + 1) }
  const stopped = () => setLoaded({ error: t('previewStopped') })
  return (
    <Screen title={title} onBack={() => pop()} scroll={false} actions={<IconButton icon={RotateCw} label={t('reload')} onPress={reload} disabled={!loaded} />}>
      {!loaded ? <View style={styles.center}><ActivityIndicator color={theme.text3} /></View>
        : 'error' in loaded ? <View style={styles.center}><EmptyState icon={CircleAlert} title={loaded.error} action={<Button label={t('retry')} onPress={reload} />} /></View>
        : (
          <>
            {loaded.page.omitted > 0 ? <View style={styles.note}><Muted>{t('previewOmitted', { count: loaded.page.omitted })}</Muted></View> : null}
            <WebView
              key={round}
              source={{ html: loaded.page.html, baseUrl: 'about:blank' }}
              originWhitelist={ANY_ADDRESS}
              onShouldStartLoadWithRequest={stays}
              injectedJavaScriptBeforeContentLoaded={NO_WEBRTC}
              injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
              incognito
              domStorageEnabled={false}
              allowFileAccess={false}
              allowsLinkPreview={false}
              geolocationEnabled={false}
              mixedContentMode="never"
              webviewDebuggingEnabled={__DEV__}
              // Not loaded again by itself: a page that ran out of memory would do so every time.
              onContentProcessDidTerminate={stopped}
              onRenderProcessGone={stopped}
              style={[styles.page, { backgroundColor: theme.bg }]}
              containerStyle={{ marginBottom: insets.bottom }}
            />
          </>
        )}
    </Screen>
  )
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.xl },
  note: { paddingHorizontal: space.lg, paddingBottom: space.sm },
  page: { flex: 1 }
})
