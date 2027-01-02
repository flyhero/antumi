import { isPinnedPluginEntry, marketReach } from '@antumi/protocol'
import { getLanguage, t } from '../i18n'
import { statusText, updatedText, type MarketRow } from '../plugin-market-view'
import { accessView, type AccessLine } from '../plugin-access-view'
import { useBackendLocationShown } from '../backend-location-state'
import { BranchIcon, ClockIcon, CodeIcon, DownloadIcon, ExternalIcon, TagIcon, FileChangesIcon, GlobeIcon, ShieldCheckIcon, TerminalIcon } from './icons'
import { MarketDetailDialog, MarketDetailHero } from './MarketDetailDialog'
import { PluginAuthorAvatar } from './PluginAuthorAvatar'
import { PluginIconMark } from './PluginIconMark'
import { PluginRepositoryLink } from './PluginRepositoryLink'

function lineIcon(id: string) {
  if (id.startsWith('network')) return <GlobeIcon />
  if (id.startsWith('file:')) return <FileChangesIcon />
  if (id.startsWith('process:') || id.startsWith('env:')) return <TerminalIcon />
  if (id === 'code' || id.startsWith('mcp:')) return <CodeIcon />
  return <ShieldCheckIcon />
}

function AccessGroup({ heading, lines, note }: { heading: string; lines: AccessLine[]; note?: string }) {
  if (lines.length === 0) return null
  return <section className="plugin-notice-group">
    <h5>{note && lines[0] && lineIcon(lines[0].id)}{heading} <span>{lines.length}</span>{note && <small>{note}</small>}</h5>
    <ul className="plugin-notice-list" data-columns={note && lines.length > 1 ? '' : undefined}>
      {lines.map((line) => <li key={line.id} className="plugin-notice">
        {!note && <span className="plugin-notice-icon" aria-hidden="true">{lineIcon(line.id)}</span>}
        <span className="plugin-notice-text">
          <span className="plugin-notice-title">{line.text}</span>
          {line.why && <span className="plugin-notice-why">{line.why}</span>}
        </span>
      </li>)}
    </ul>
  </section>
}

// One market entry in full: what is known of it before anything is downloaded. No README is
// fetched; the access list is the one the index pins, and an unscanned entry has none.
export type PluginMarketDetailProps = {
  row: MarketRow
  busy: boolean
  // This entry is being installed or updated now.
  working: boolean
  status: string | null
  onInstall: () => void
  onUpdate?: () => void
  // Opens it among the installed ones, where it is turned off, set up or removed.
  onManage?: () => void
}

function PluginMarketDetail({ row, busy, working, status, onInstall, onUpdate, onManage }: PluginMarketDetailProps) {
  const { entry } = row
  const remote = useBackendLocationShown()
  // The picture goes right before the name, wherever the language puts that.
  const [beforeAuthor, afterAuthor] = t('PluginMarket.by', { author: '\0' }).split('\0')
  const view = isPinnedPluginEntry(entry) ? accessView(marketReach(entry)) : null
  return <>
    <MarketDetailHero logo={<span className="market-logo" data-image={row.icon && 'data' in row.icon ? '' : undefined}><PluginIconMark icon={row.icon} /></span>} name={row.name}
      meta={<>{beforeAuthor}<PluginAuthorAvatar author={row.author} />{row.author}{afterAuthor}{row.kinds.length > 0 && <> · {t('PluginMarket.contributes', { kinds: row.kinds.join(t('labels.listSeparator')) })}</>}</>}
      action={<>
        {row.installed && onManage && <button type="button" className="button" onClick={onManage}>{t('PluginMarket.manage')}</button>}
        {row.update !== null && onUpdate
          ? <button type="button" className="button primary" disabled={busy} onClick={onUpdate}>{working ? t('PluginSettings.processing') : t('PluginSettings.updateTo', { version: row.update })}</button>
          : <button type="button" className="button primary" disabled={busy || row.installed || row.unsupportedOn !== null} onClick={onInstall}>
              {row.installed ? t('PluginSettings.installed') : row.unsupportedOn !== null ? t('PluginMarket.unsupported') : working ? t('PluginSettings.processing') : t('PluginSettings.installPlugin')}
            </button>}
      </>}
      description={row.description}
      links={<>
        <span><BranchIcon /><span className="visually-hidden">{t('PluginMarket.repository')}</span><PluginRepositoryLink repository={entry.repository} /><ExternalIcon /></span>
        <a className="plugin-repository" href={`https://github.com/${entry.repository}/issues`} target="_blank" rel="noreferrer">{t('PluginMarket.feedback')}<ExternalIcon /></a>
      </>} />
    {status && <p className="settings-status" role="status" data-ok>{status}</p>}
    {row.platforms !== null && row.unsupportedOn !== null && <p className="update-hint">{t('PluginMarket.unsupportedOn', { platforms: row.platforms, platform: row.unsupportedOn })}</p>}
    <dl className="market-stats">
      {row.downloads !== null && <div><dt><DownloadIcon />{t('PluginMarket.downloadLabel')}</dt><dd>{row.downloads.toLocaleString(getLanguage())}</dd></div>}
      {row.version !== null && <div><dt><TagIcon />{t('PluginMarket.versionLabel')}</dt><dd>v{row.version}</dd></div>}
      {row.updatedAt !== null && <div title={updatedText(row.updatedAt)}><dt><ClockIcon />{t('PluginMarket.updatedLabel')}</dt><dd>{new Date(row.updatedAt).toLocaleDateString(getLanguage())}</dd></div>}
      <div data-scanned={row.status.kind === 'scanned' ? '' : undefined} data-unscanned={row.status.kind === 'scanned' ? undefined : ''} title={statusText(row.status)}>
        <dt><ShieldCheckIcon />{t('PluginMarket.scanLabel')}</dt>
        <dd>{row.status.kind === 'scanned' ? t('PluginMarket.scanComplete') : t('PluginMarket.unscanned')}</dd>
      </div>
    </dl>
    <section className="plugin-market-detail-access">
      <div className="market-access-title">
        <h4>{t('PluginMarket.accessHeading')}</h4>
        {row.platforms !== null && <span className="plugin-tag" data-warn={row.unsupportedOn !== null ? '' : undefined}>{t('PluginMarket.platformsOnly', { platforms: row.platforms })}</span>}
        {row.code !== null && <span><CodeIcon />{row.code ? t('PluginAccess.hasCode') : t('PluginAccess.noCode')}</span>}
      </div>
      {view && isPinnedPluginEntry(entry) ? <div>
        <AccessGroup heading={t('PluginAccess.antumiHeading')} lines={view.antumi} />
        <AccessGroup heading={t('PluginMarket.networkLabel')} note={t('PluginAccess.declaredHeading')} lines={view.declared.filter(line => line.id.startsWith('network'))} />
        <AccessGroup heading={t('PluginMarket.filesLabel')} note={t('PluginAccess.declaredHeading')} lines={view.declared.filter(line => line.id.startsWith('file:'))} />
        <AccessGroup heading={t('PluginMarket.processesLabel')} note={t('PluginAccess.declaredHeading')} lines={view.declared.filter(line => line.id.startsWith('process:'))} />
        {view.antumi.length === 0 && view.declared.length === 0 && <p className="plugin-access-empty">{t('PluginAccess.declaredNone')}</p>}
        <AccessGroup heading={t('PluginEvents.heading')} lines={view.brings} />
        <AccessGroup heading={t('PluginRuns.beforeTool')} lines={view.asks} />
        <AccessGroup heading={t('PluginMarket.envLabel')} note={t('PluginAccess.envHeading')} lines={view.env} />
        {remote && (entry.access.files.length > 0 || entry.access.processes.length > 0) && <p className="plugin-access-empty">{t('PluginAccess.remoteNote')}</p>}
      </div> : <p className="plugin-access-empty">{t('PluginMarket.noAccessList')}</p>}
    </section>
  </>
}

// The same over what opened it: the market's page, or a file that nothing installed can show.
export function PluginMarketDetailDialog({ refusal, onClose, ...detail }: PluginMarketDetailProps & {
  // Why the last install or update of it failed.
  refusal: string | null
  onClose: () => void
}) {
  return <MarketDetailDialog title={t('PluginMarket.details')} refusal={refusal} onClose={onClose}><PluginMarketDetail {...detail} /></MarketDetailDialog>
}
