import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import { isProtectedFolder, protectedFolders, PermissionView, type MacPermission, type PermissionCommand } from '../../../shared/mac-permissions'
import { useOccludesBrowser } from '../browser-occlusion'
import { t, useLocale } from '../i18n'
import { CheckIcon, ChevronDownIcon, CloseIcon, ExternalIcon, FolderIcon, MicIcon, MonitorIcon, ShieldIcon } from './icons'
import './mac-permissions.css'

const useGuide = create<{ view: PermissionView | null; busy: boolean; failed: boolean }>()(() => ({
  view: null, busy: false, failed: false
}))

export function hasMacPermissions(): boolean {
  return typeof window !== 'undefined' && window.antumi?.platform === 'darwin' && !!window.antumi.macPermissions
}

export function openMacPermissions(): void {
  void send('manage')
}

async function send(command: PermissionCommand): Promise<void> {
  if (!hasMacPermissions() || useGuide.getState().busy) return
  useGuide.setState({ busy: true })
  try {
    const result = await window.antumi?.macPermissions?.(command)
    const view = PermissionView.nullable().parse(result)
    useGuide.setState({ view, failed: false })
  } catch {
    useGuide.setState({ failed: command !== 'resume' })
  } finally {
    useGuide.setState({ busy: false })
  }
}

export function MacPermissionGuide() {
  const { view, busy, failed } = useGuide()
  useEffect(() => { void send('resume') }, [])
  return view || failed ? <PermissionDialog view={view} busy={busy} failed={failed} /> : null
}

function PermissionDialog({ view, busy, failed }: { view: PermissionView | null; busy: boolean; failed: boolean }) {
  useOccludesBrowser()
  useLocale((state) => state.language)
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const [expanded, setExpanded] = useState(() => !!view?.selected && isProtectedFolder(view.selected))
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    element?.querySelector<HTMLHeadingElement>('h2')?.focus()
    const refresh = () => { void send('refresh') }
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      element?.close()
    }
  }, [])
  function finish() {
    if (busy) return
    if (failed) useGuide.setState({ view: null, failed: false })
    else void send('finish')
  }
  function actions(key: MacPermission) {
    if (!view) return null
    const access = view.access[key]
    const folder = isProtectedFolder(key)
    const blocked = access === 'blocked' && (folder || view.selected === key)
    const reset = key !== 'disk' && view.canReset && blocked
    const settings = key === 'disk' ? access !== 'granted'
      : access === 'restricted' || blocked || (view.error === 'reset' && view.selected === key)
    const allow = () => void send({ action: 'request', key })
    return <div className="permission-actions">
      {access === 'granted' && <span className="permission-granted"><CheckIcon />{folder ? t('MacPermissions.readable') : t('MacPermissions.granted')}</span>}
      {access === 'restricted' && <span>{t('MacPermissions.restricted')}</span>}
      {access === 'unavailable' && <span>{t('MacPermissions.unavailable')}</span>}
      {reset && <button type="button" className="button" disabled={busy} onClick={() => void send({ action: 'reset', key })}>{t('Native.permissionReset')}</button>}
      {folder && <button type="button" className="button" disabled={busy} onClick={allow}>{t('MacPermissions.check')}</button>}
      {!folder && access !== 'granted' && !settings && !reset && <button type="button" className="button" disabled={busy} onClick={allow}>{t('MacPermissions.allow')}<ExternalIcon /></button>}
      {settings && <button type="button" className="button" disabled={busy} onClick={() => void send({ action: 'settings', key })}>
        {key !== 'disk' ? t('MacPermissions.settings') : t('MacPermissions.reviewDisk')}<ExternalIcon />
      </button>}
    </div>
  }
  const names = { documents: t('Native.permissionDocuments'), desktop: t('Native.permissionDesktop'), downloads: t('Native.permissionDownloads') }
  const error = failed ? t('MacPermissions.saveError') : view?.error === 'open' ? t('MacPermissions.openError')
    : view?.error === 'request' ? t('MacPermissions.requestError') : view?.error === 'reset' ? t('MacPermissions.resetError') : null
  return <dialog ref={dialog} className="modal mac-permissions" aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); finish() }}>
    <div className="modal-body">
      <header className="modal-header">
        <h2 id={titleId} tabIndex={-1}>{t('MacPermissions.title')}</h2>
        <button type="button" className="icon-button modal-close" aria-label={t('BackdropPicker.close')} disabled={busy} onClick={finish}><CloseIcon /></button>
      </header>
      <p className="permission-intro">{t('MacPermissions.intro')}</p>
      <div className="permission-list">
        {view && <section>
          <PermissionRow icon={<FolderIcon />} name={t('MacPermissions.folders')} hint={t('MacPermissions.folderHint')}>
            <button type="button" className="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? t('MacPermissions.collapse') : t('MacPermissions.choose')}<ChevronDownIcon />
            </button>
          </PermissionRow>
          {expanded && <div className="permission-folders">
            <p>{t('MacPermissions.folderCheck')}</p>
            {protectedFolders.map((key) => <div key={key} className="permission-folder" role="group" aria-label={names[key]}>
              <span>{names[key]}</span>{actions(key)}
            </div>)}
          </div>}
        </section>}
        {view && <PermissionRow icon={<ShieldIcon />} name={t('MacPermissions.disk')}
          hint={view.selected === 'disk' && view.access.disk !== 'granted' ? t('MacPermissions.diskHelp') : t('MacPermissions.diskHint')}>{actions('disk')}</PermissionRow>}
        {view && <PermissionRow icon={<MicIcon />} name={t('Native.permissionMicLabel')}
          hint={t('MacPermissions.micHint')}>{actions('microphone')}</PermissionRow>}
        {view && <PermissionRow icon={<MonitorIcon />} name={t('Native.permissionScreen')}
          hint={t('MacPermissions.screenHint')}>{actions('screen')}</PermissionRow>}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer className="modal-footer">
        <button type="button" className="button primary modal-submit" disabled={busy} onClick={finish}>{t('MacPermissions.done')}</button>
      </footer>
    </div>
  </dialog>
}

function PermissionRow({ icon, name, hint, children }: { icon: ReactNode; name: string; hint: string; children: ReactNode }) {
  return <div className="permission-row" role="group" aria-label={name}>
    <span className="permission-icon">{icon}</span>
    <div className="permission-detail"><strong>{name}</strong><p>{hint}</p></div>
    {children}
  </div>
}
