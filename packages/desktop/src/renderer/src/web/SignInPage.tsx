import { useEffect, useRef, useState } from 'react'
import { t, useLocale } from '../i18n'
import { TOKEN_KEY, type GatewayApi } from './gateway-api'
import { ScanSignIn } from './ScanSignIn'
import { browserName, pastedSignInCode } from './sign-in-code'
import type { SignInProblem } from './ui'

// A browser without a sign-in, or whose sign-in ended while the interface was open. A modal dialog, so
// it covers any dialog already up, and what was typed underneath is still there afterwards.
export function SignInPage({ api, problem, code, onSubmitter, onDone }: {
  api: GatewayApi
  problem: SignInProblem | null
  // One that could not be tried yet, to try again.
  code: string | null
  onSubmitter: (submit: ((code: string) => void) | null) => void
  onDone: () => void
}) {
  useLocale((state) => state.language)
  const dialog = useRef<HTMLDialogElement>(null)
  const [text, setText] = useState(problem === 'unreachable' ? code ?? '' : '')
  const [shown, setShown] = useState<SignInProblem | 'invalid' | null>(problem)
  const [busy, setBusy] = useState(false)

  const submit = async (next: string | null) => {
    if (!next) { setShown('invalid'); return }
    setBusy(true)
    const answer = await api.signIn(next, browserName(navigator.userAgent))
    setBusy(false)
    if (answer === 'signed-in') onDone()
    else setShown(answer)
  }

  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
    onSubmitter((next) => void submit(next))
    // Signed in from another tab of this browser.
    const onStorage = (event: StorageEvent) => { if (event.key === TOKEN_KEY && event.newValue) onDone() }
    window.addEventListener('storage', onStorage)
    return () => {
      onSubmitter(null)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const message = shown === 'refused' ? t('WebPage.refused')
    : shown === 'unreachable' ? t('WebPage.unreachable')
    : shown === 'ended' ? t('WebPage.ended')
    : shown === 'invalid' ? t('WebPage.invalid') : null
  return (
    <dialog ref={dialog} className="web-sign-in" aria-labelledby="web-sign-in-title" onCancel={(event) => event.preventDefault()}>
      <form className="web-sign-in-body" onSubmit={(event) => { event.preventDefault(); if (!busy) void submit(pastedSignInCode(text)) }}>
        <h1 id="web-sign-in-title">{t('WebPage.title')}</h1>
        {message && <p className="web-sign-in-problem" role="alert">{message}</p>}
        <ScanSignIn api={api} onDone={onDone} />
        <p>{t('WebPage.howTo')}</p>
        <label className="web-sign-in-field">
          <span>{t('WebPage.linkOrCode')}</span>
          <input className="input" value={text} autoFocus autoComplete="off" spellCheck={false} disabled={busy} onChange={(event) => setText(event.target.value)} />
        </label>
        <button type="submit" className="button primary" disabled={busy || !text.trim()}>{busy ? t('WebPage.signingIn') : t('WebPage.signIn')}</button>
      </form>
    </dialog>
  )
}
