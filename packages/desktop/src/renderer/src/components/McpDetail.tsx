import type { McpRegistryEntry, McpRegistryInput } from '@antumi/protocol'
import { t } from '../i18n'
import { mcpInitial, mcpMark } from '../mcp-marks'
import { ExternalIcon, GlobeIcon, OfficialBadgeIcon, ShieldCheckIcon, TagIcon, TerminalIcon } from './icons'
import { MarketLogo } from './MarketCardHead'
import { MarketDetailDialog, MarketDetailHero } from './MarketDetailDialog'

// Only on the servers Antumi lists: a stranger's entry never wears a known brand's mark.
export const entryMark = (entry: McpRegistryEntry) => (entry.official ? mcpMark(entry.transport) : null)

export function OfficialBadge() {
  return <span className="mcp-official" role="img" aria-label={t('McpDiscover.official')} title={t('McpDiscover.official')}><OfficialBadgeIcon /></span>
}

function Inputs({ inputs }: { inputs: readonly McpRegistryInput[] }) {
  return <ul className="plugin-notice-list">{inputs.map((input) => <li key={input.key} className="plugin-notice">
    <span className="plugin-notice-text">
      <code className="plugin-notice-title">{input.key}</code>
      {input.description && <span className="plugin-notice-why">{input.description}</span>}
    </span>
  </li>)}</ul>
}

// What adding a server would run or reach, and what it asks for, before it is added. Its tools are
// not here: only a server that answers can say what they are.
export function McpDetailDialog({ entry, description, added, onAdd, onShowAdded, onClose }: {
  entry: McpRegistryEntry
  description: string
  added: boolean
  onAdd: () => void
  onShowAdded: () => void
  onClose: () => void
}) {
  const { transport } = entry
  const remote = transport.type === 'http'
  const required = entry.inputs.filter((input) => input.required)
  const optional = entry.inputs.filter((input) => !input.required)
  // Publishers often mark a connection string or key optional that the server is no use without.
  const nothingRequired = optional.length > 0 ? t('McpDiscover.needsOnlyOptional') : remote ? t('McpDiscover.needsNothingRemote') : t('McpDiscover.needsNothing')
  return <MarketDetailDialog title={t('McpDiscover.details')} onClose={onClose}>
    <MarketDetailHero logo={<MarketLogo image={entryMark(entry)} icon={mcpInitial(entry.title)} identity={entry.id} />} name={entry.title}
      badge={entry.official && <OfficialBadge />} meta={entry.publisher}
      action={added
        ? <button type="button" className="button" onClick={onShowAdded}>{t('McpDiscover.addedView')}</button>
        : <button type="button" className="button primary" onClick={onAdd}>{t('McpDiscover.add')}</button>}
      description={description}
      links={entry.link && <a href={entry.link} target="_blank" rel="noreferrer">{t('McpDiscover.docs')}<ExternalIcon /></a>} />
    {!entry.official && <p className="settings-note warning">{remote ? t('McpDiscover.unreviewedRemote') : t('McpDiscover.unreviewedCommand')}</p>}
    <dl className="market-stats">
      <div><dt>{remote ? <GlobeIcon /> : <TerminalIcon />}{t('McpDiscover.runsLabel')}</dt><dd>{t(`McpDiscover.runtime.${entry.runtime}`)}</dd></div>
      <div><dt><TagIcon />{t('PluginMarket.versionLabel')}</dt><dd>{entry.version}</dd></div>
    </dl>
    <section className="plugin-market-detail-access">
      <section className="plugin-notice-group">
        <h5>{remote ? <GlobeIcon /> : <TerminalIcon />}{remote ? t('McpDiscover.connectsTo') : t('McpDiscover.runsCommand')}</h5>
        <code className="market-detail-code">{remote ? transport.url : [transport.command, ...transport.args].join(' ')}</code>
      </section>
      <section className="plugin-notice-group">
        <h5><ShieldCheckIcon />{t('McpDiscover.needs')}{required.length > 0 && <> <span>{required.length}</span></>}</h5>
        {required.length > 0 ? <Inputs inputs={required} /> : <p className="plugin-notice-why">{nothingRequired}</p>}
      </section>
      {optional.length > 0 && <details className="plugin-notice-group market-detail-optional">
        <summary>{t('McpDiscover.optionalInputs', { count: optional.length })}</summary>
        <Inputs inputs={optional} />
      </details>}
    </section>
  </MarketDetailDialog>
}
