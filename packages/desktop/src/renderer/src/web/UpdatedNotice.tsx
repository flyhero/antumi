import { t, useLocale } from '../i18n'

// The gateway serves a newer build than this page's. Never reloaded for the user: what they have typed
// and not sent would go with it.
export function UpdatedNotice({ onDismiss }: { onDismiss: () => void }) {
  useLocale((state) => state.language)
  return (
    <div className="web-updated" role="status">
      <span>{t('WebPage.updated')}</span>
      <button type="button" className="button primary small" onClick={() => location.reload()}>{t('WebPage.reload')}</button>
      <button type="button" className="button ghost small" onClick={onDismiss}>{t('WebPage.later')}</button>
    </div>
  )
}
