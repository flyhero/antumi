import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles.css'
import './web.css'
import { languageReady, startLanguage, t } from '../i18n'
import { usePreferences } from '../preferences'
import type { GatewayApi } from './gateway-api'
import { SignInPage } from './SignInPage'
import { UpdatedNotice } from './UpdatedNotice'

// What a page in a browser shows of its own around the interface: the sign-in page and the notice of
// a newer build. Each has a root of its own, so neither needs the app to be loaded or working.
export type SignInProblem = 'refused' | 'unreachable' | 'ended'

// The app does these itself once it is loaded; before that nothing has.
async function prepare(): Promise<void> {
  const root = document.documentElement
  if (root.dataset.palette) return
  const { theme, palette, language } = usePreferences.getState()
  if (theme !== 'system') root.dataset.theme = theme
  root.dataset.palette = palette
  void startLanguage(language)
  await languageReady()
}

function mount(): { root: ReturnType<typeof createRoot>; remove(): void } {
  const element = document.body.appendChild(document.createElement('div'))
  const root = createRoot(element)
  return { root, remove: () => { root.unmount(); element.remove() } }
}

let submit: ((code: string) => void) | null = null

// A sign-in link opened while the page is up.
export function enterCode(code: string): void {
  submit?.(code)
}

export async function showSignIn(api: GatewayApi, problem: SignInProblem | null, code: string | null): Promise<void> {
  await prepare()
  const { root, remove } = mount()
  await new Promise<void>((resolve) => root.render(
    <StrictMode>
      <SignInPage api={api} problem={problem} code={code} onSubmitter={(next) => { submit = next }} onDone={resolve} />
    </StrictMode>
  ))
  remove()
}

let updated = false

// Once per page: dismissed, it stays away until the page is loaded again.
export async function showUpdated(): Promise<void> {
  if (updated) return
  updated = true
  await prepare()
  const { root, remove } = mount()
  root.render(<StrictMode><UpdatedNotice onDismiss={remove} /></StrictMode>)
}

export function dropProblemText(problem: 'too-large' | 'failed'): string {
  return problem === 'too-large' ? t('WebPage.dropTooLarge') : t('WebPage.dropFailed')
}

// A file with unsaved edits exists only in this page; everything else typed is kept in the browser.
export async function warnUnsaved(): Promise<void> {
  const { hasUnsavedFiles } = await import('../file-tabs')
  window.addEventListener('beforeunload', (event) => { if (hasUnsavedFiles()) event.preventDefault() })
}
