import { useEffect, useState } from 'react'
import type { WebScanOpened } from '@antumi/protocol'
import { PairingQrCode } from '../components/PairingQrCode'
import { t } from '../i18n'
import type { GatewayApi } from './gateway-api'
import { browserName } from './sign-in-code'

type Ended = 'refused' | 'expired' | 'unreachable'

// Signing in with a paired phone (docs/WEB.md, 扫码登录). Shows nothing where no phone could. A code
// that ran out is renewed only when asked, so a page left open asks for nothing.
export function ScanSignIn({ api, onDone }: { api: GatewayApi; onDone: () => void }) {
  const [round, setRound] = useState(0)
  const [opened, setOpened] = useState<WebScanOpened | null>(null)
  const [ended, setEnded] = useState<Ended | null>(null)

  useEffect(() => {
    const left = new AbortController()
    const run = async () => {
      const scan = await api.openScan(browserName(navigator.userAgent))
      if (left.signal.aborted) return
      setOpened(scan)
      if (!scan) return
      setEnded(null)
      let state: Awaited<ReturnType<GatewayApi['waitScan']>> = 'waiting'
      while (state === 'waiting' && !left.signal.aborted) state = await api.waitScan(scan.token, left.signal)
      if (left.signal.aborted || state === 'waiting') return
      if (state === 'allowed') onDone()
      else setEnded(state)
    }
    void run()
    return () => left.abort()
  }, [round])

  if (!opened) return null
  return (
    <>
      <div className="web-scan">
        <p>{t('WebPage.scanHowTo')}</p>
        <div className={ended ? 'web-scan-code ended' : 'web-scan-code'}>
          <PairingQrCode text={opened.link} label={t('WebPage.scanLabel')} />
          {ended && <button type="button" className="button" onClick={() => setRound(round + 1)}>{t('WebPage.scanAgain')}</button>}
        </div>
        <p role={ended ? 'alert' : undefined}>
          {ended === 'refused' ? t('WebPage.scanRefused')
            : ended === 'expired' ? t('WebPage.scanExpired')
            : ended === 'unreachable' ? t('WebPage.unreachable')
            : t('WebPage.scanDigits', { code: `${opened.code.slice(0, 4)} ${opened.code.slice(4)}` })}
        </p>
      </div>
      <div className="web-sign-in-or">{t('WebPage.orLink')}</div>
    </>
  )
}
