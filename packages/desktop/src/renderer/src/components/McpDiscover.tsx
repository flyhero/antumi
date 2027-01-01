import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { McpRegistryCatalog, McpRegistryEntry, McpRegistrySearch, McpServer } from '@antumi/protocol'
import { usePerform } from '../core-store'
import { getLocale, t } from '../i18n'
import { mcpInitial, serverRuns } from '../mcp-marks'
import { SearchIcon } from './icons'
import { MarketCardHead } from './MarketCardHead'
import { entryMark, McpDetailDialog, OfficialBadge } from './McpDetail'

const CATEGORIES = ['work', 'product', 'create', 'growth', 'research', 'code', 'test', 'infra'] as const
type Category = (typeof CATEGORIES)[number]

// Whether a server already runs this entry, whichever version it was added at.
export function entryAdded(entry: McpRegistryEntry, servers: readonly McpServer[]): boolean {
  const target = entry.transport.type === 'http' ? entry.transport.url : entry.package
  return target !== null && servers.some(({ transport }) => serverRuns(transport, target))
}

function EntryCard({ entry, added, onAdd, onShowAdded }: { entry: McpRegistryEntry; added: boolean; onAdd: () => void; onShowAdded: () => void }) {
  const description = (getLocale() === 'zh-CN' ? entry.descriptionZh : null) ?? entry.description
  const [open, setOpen] = useState(false)
  return <li className="market-card">
    <MarketCardHead image={entryMark(entry)} onOpen={() => setOpen(true)} icon={mcpInitial(entry.title)} identity={entry.id} name={entry.title}
      badge={entry.official && <OfficialBadge />} meta={entry.publisher}
      action={added
        ? <button type="button" className="market-get" onClick={onShowAdded}>{t('McpDiscover.addedView')}</button>
        : <button type="button" className="market-get" onClick={onAdd}>{t('McpDiscover.add')}</button>} />
    <p className="market-card-description" title={description}>{description}</p>
    <div className="market-card-foot">
      <span>{t(`McpDiscover.runtime.${entry.runtime}`)}</span>
      {entry.link && <a href={entry.link} target="_blank" rel="noreferrer">{t('McpDiscover.docs')}</a>}
      <span className="market-card-version">{entry.version}</span>
    </div>
    {open && <McpDetailDialog entry={entry} description={description} added={added} onClose={() => setOpen(false)}
      onAdd={() => { setOpen(false); onAdd() }} onShowAdded={() => { setOpen(false); onShowAdded() }} />}
  </li>
}

// MCP servers to add: the ones Antumi lists, by what they are for, and a search of the official
// registry. Adding one opens the server form filled in; nothing runs before the user saves it.
export function McpDiscover({ servers, onAdd, onShowAdded }: { servers: readonly McpServer[]; onAdd: (entry: McpRegistryEntry) => void; onShowAdded: () => void }) {
  const perform = usePerform()
  const [catalog, setCatalog] = useState<McpRegistryCatalog | 'loading' | 'failed'>('loading')
  const [category, setCategory] = useState<Category | null>(null)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<(McpRegistrySearch & { query: string }) | null>(null)
  const [searching, setSearching] = useState(false)
  const request = useRef(0)

  const load = async () => {
    setCatalog('loading')
    setCatalog(await perform((rpc) => rpc.call('mcpServers.discover', {})) ?? 'failed')
  }
  useEffect(() => { void load() }, [])

  const search = async (text: string, more?: McpRegistrySearch) => {
    const id = ++request.current
    setSearching(true)
    try {
      const page = await perform((rpc) => rpc.call('mcpServers.search', { query: text, ...(more?.nextCursor ? { cursor: more.nextCursor } : {}) }))
      if (id !== request.current || !page) return
      const before = more?.entries ?? []
      const fresh = page.entries.filter((entry) => !before.some((each) => each.id === entry.id))
      setFound({ query: text, entries: [...before, ...fresh], unsupported: (more?.unsupported ?? 0) + page.unsupported, nextCursor: page.nextCursor })
    } finally {
      if (id === request.current) setSearching(false)
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (query.trim()) void search(query.trim())
  }
  const clear = () => {
    request.current += 1
    setQuery('')
    setFound(null)
    setSearching(false)
  }
  const cards = (entries: readonly McpRegistryEntry[]) => <ul className="market-grid">
    {entries.map((entry) => <EntryCard key={entry.id} entry={entry} added={entryAdded(entry, servers)} onAdd={() => onAdd(entry)} onShowAdded={onShowAdded} />)}
  </ul>
  const listed = typeof catalog === 'string' ? [] : catalog.entries

  return <>
    <form className="mcp-search" role="search" onSubmit={submit}>
      <label className="market-search"><SearchIcon /><input value={query} onChange={(event) => { if (event.target.value) setQuery(event.target.value); else clear() }} placeholder={t('McpDiscover.searchPlaceholder')} aria-label={t('McpDiscover.searchLabel')} maxLength={200} spellCheck={false} autoComplete="off" /></label>
      <button type="submit" className="button" disabled={searching || !query.trim()}>{searching ? t('SkillsSettingsSection.searching') : t('SkillsSettingsSection.search')}</button>
      {(query || found) && <button type="button" className="button" onClick={clear}>{t('SidebarSearch.clear')}</button>}
    </form>
    <div className="mcp-results">
      {found ? <>
        <p className="settings-note" role="status">{found.entries.length === 0 ? t('McpDiscover.noneFound', { query: found.query }) : t('McpDiscover.searchNote')}{found.unsupported > 0 && ` ${t('McpDiscover.unsupported', { count: found.unsupported })}`}</p>
        {cards(found.entries)}
        {found.nextCursor && <button type="button" className="button" disabled={searching} onClick={() => void search(found.query, found)}>{searching ? t('SkillsSettingsSection.searching') : t('McpDiscover.more')}</button>}
      </> : catalog === 'loading' ? <progress aria-label={t('McpDiscover.loading')} />
        : catalog === 'failed' ? <p className="settings-empty" role="status">{t('McpDiscover.failed')} <button type="button" className="button" onClick={() => void load()}>{t('AppUpdate.retry')}</button></p>
        : <>
          <div className="market-filters"><div className="market-categories" role="group" aria-label={t('PluginMarket.categories')}>
            {[null, ...CATEGORIES].map((id) => <button key={id ?? 'all'} type="button" aria-pressed={category === id} onClick={() => setCategory(id)}>{t(`McpDiscover.category.${id ?? 'all'}`)}</button>)}
          </div></div>
          {catalog.incomplete && <p className="settings-note" role="status">{t('McpDiscover.incomplete')} <button type="button" className="button ghost" onClick={() => void load()}>{t('AppUpdate.retry')}</button></p>}
          {cards(category ? listed.filter((entry) => entry.category === category) : listed)}
          <p className="settings-note">{t('McpDiscover.catalogNote')}</p>
        </>}
    </div>
  </>
}
