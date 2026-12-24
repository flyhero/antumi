import type { PluginsState } from '@antumi/protocol'
import { t } from '../i18n'

// In place of the plugins when core could not read their records: why, and which file it is.
export function PluginRecordsUnreadable({ unreadable }: { unreadable: NonNullable<PluginsState['unreadable']> }) {
  return <section className="plugin-unreadable" role="alert">
    <h3 className="settings-subsection-title">{t('PluginRecords.title')}</h3>
    <p>{unreadable.cause === 'newer' ? t('PluginRecords.newer') : t('PluginRecords.broken')}</p>
    <p className="mono plugin-unreadable-file">{unreadable.file}</p>
    <p className="muted">{unreadable.detail}</p>
    <p>{t('PluginRecords.kept')}</p>
  </section>
}
