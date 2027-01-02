import { MarketCardHead } from './MarketCardHead'
import { getLanguage, t } from '../i18n'
import { useId, useRef, useState, type FormEvent } from 'react'
import { AGENT_KINDS, agentDescriptor, knowledgeBaseSkillRefs, skillRepositoryUrl, type RecommendedSkillRepo, type SkillRepo, type SkillSearchResult } from '@antumi/protocol'
import { useEffect } from 'react'
import { setChatSettings, useCore, usePerform, useHostKey } from '../core-store'
import { useWindow } from '../window-store'
import { canPickFolder, pickFolder } from '../desktop-bridge'
import { agentLabel } from '../labels'
import { Segmented, SettingsGroup, SettingsRow, Toggle } from './SettingsControls'
import { SkillActivationDialog } from './SkillActivationDialog'
import { SkillDetailDialog } from './SkillDetail'
import { SkillRepoSettings } from './SkillRepoSettings'
import { SettingsEmptyState } from './SettingsEmptyState'
import { LocalSkillsList } from './LocalSkillsList'
import { askConfirm } from '../confirm-dialog'
import { BoltIcon, InfoIcon } from './icons'
import { GitInstallHint } from './GitInstallHint'
import { useWorkbuddyPluginsTab, WORKBUDDY_PLUGINS_TAB, WorkbuddyPlugins } from './WorkbuddyPlugins'
import { useGitMissing } from '../git-requirement'
import { useHostPlace } from '../host-place'

// Available installation routes, after the installed library.
export type SkillAddTab = 'recommended' | 'search' | 'url' | 'folder'
type SkillTab = 'installed' | 'local' | SkillAddTab | typeof WORKBUDDY_PLUGINS_TAB

export function skillAddTabs(options: { recommended: boolean; search: boolean; folder: boolean }): SkillAddTab[] {
  const tabs: SkillAddTab[] = []
  if (options.recommended) tabs.push('recommended')
  if (options.search) tabs.push('search')
  tabs.push('url')
  if (options.folder) tabs.push('folder')
  return tabs
}

// Keep the chosen tab when it is still offered; otherwise the first one, which is the richest.
export function activeSkillAddTab(tabs: readonly SkillAddTab[], tab: SkillAddTab): SkillAddTab {
  return tabs.includes(tab) ? tab : tabs[0] ?? 'url'
}

export function SkillCard({ repo, installed, canManage, blocked, onManage }: { repo: RecommendedSkillRepo | SkillSearchResult; installed: SkillRepo | undefined; canManage: boolean; blocked: boolean; onManage: (id: string) => void }) {
  const perform = usePerform()
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)
  const showDetails = () => { setRefusal(null); setOpen(true) }
  const install = async () => {
    setRefusal(null)
    setBusy(true)
    try {
      const saved = await perform((rpc) => rpc.call('skills.install', { url: repo.url }), setRefusal)
      if (saved) { setOpen(false); onManage(saved.id) }
    } finally { setBusy(false) }
  }
  const name = 'source' in repo ? repo.source.slice(repo.source.lastIndexOf('/') + 1) || repo.source : repo.name
  const info = 'license' in repo ? repo.license : repo.installs > 0 ? t('SkillsSettingsSection.installsCount', { value1: repo.installs.toLocaleString(getLanguage()) }) : null
  const act = (className: string, details: boolean) => installed
    ? canManage && <button type="button" className={className} onClick={() => { setOpen(false); onManage(installed.id) }}>{t('SkillsSettingsSection.configure')}</button>
    : <button type="button" className={className} disabled={busy || blocked} aria-haspopup={details ? undefined : 'dialog'} onClick={details ? install : showDetails}>{busy ? t('SkillsSettingsSection.installing') : t('SettingsPage.install')}</button>
  return <li className="market-card">
    <MarketCardHead icon={<BoltIcon />} identity={repo.url} name={name} onOpen={showDetails}
      meta={<>{info}{installed && <span>{t('InstalledAgentsSettings.installed')}</span>}</>}
      action={act('market-get', false)} />
    {'description' in repo && <p className="market-card-description" title={repo.description}>{repo.description}</p>}
    {'source' in repo && <p className="market-card-source mono" title={repo.source}>{repo.source}</p>}
    {repo.skills.length > 0 && <details className="market-card-skills">
      <summary>{'source' in repo
        ? t('SkillsSettingsSection.matchingCount', { count: repo.skills.length })
        : t('SkillsSettingsSection.includedCount', { count: repo.skills.length })}</summary>
      <div className="settings-skill-chips">
        {repo.skills.map((skill) => <span key={skill} className="settings-skill-chip">{skill}</span>)}
      </div>
    </details>}
    {open && <SkillDetailDialog repo={repo} name={name} action={act('button primary', true)} refusal={refusal} onClose={() => setOpen(false)} />}
  </li>
}

// Search skills.sh and install from its hits. The registry finds the repository; installing it
// clones and pins the whole thing, exactly like a recommendation or a hand-typed URL. Clearing
// drops the query and the hits, and ignores a search that was already in flight.
function SearchMarket({ repos, canManage, blocked, onManage }: { repos: readonly SkillRepo[]; canManage: boolean; blocked: boolean; onManage: (id: string) => void }) {
  const perform = usePerform()
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [results, setResults] = useState<SkillSearchResult[] | null>(null)
  const request = useRef(0)

  const search = async (event: FormEvent) => {
    event.preventDefault()
    if (searching || !query.trim()) return
    const id = ++request.current
    setSearching(true)
    try {
      const found = await perform((rpc) => rpc.call('skills.search', { query: query.trim() }))
      if (id === request.current && found) setResults(found)
    } finally {
      if (id === request.current) setSearching(false)
    }
  }
  const clear = () => {
    request.current += 1
    setQuery('')
    setResults(null)
    setSearching(false)
  }
  const installedRepo = (result: SkillSearchResult) => repos.find((each) => skillRepositoryUrl(each.url) === skillRepositoryUrl(result.url))
  const canClear = query !== '' || results !== null

  return (
    <>
      <form className="settings-skill-install market-skill-search" onSubmit={(event) => void search(event)}>
        <input className="input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('SkillsSettingsSection.searchSkillsShPlaceholder')} aria-label={t('SkillsSettingsSection.searchTheSkillMarket')} spellCheck={false} autoComplete="off" />
        <button type="submit" className="button" disabled={searching || !query.trim()}>{searching ? t('SkillsSettingsSection.searching') : t('SkillsSettingsSection.search')}</button>
        {canClear && <button type="button" className="button" onClick={clear}>{t('SidebarSearch.clear')}</button>}
      </form>
      {results !== null && (results.length === 0
        ? <p className="settings-empty">{t('SkillsSettingsSection.noMatchingSkillsFound')}</p>
        : <ul className="market-grid">{results.map((result) => <SkillCard key={result.url} repo={result} installed={installedRepo(result)} canManage={canManage} blocked={blocked} onManage={onManage} />)}</ul>)}
    </>
  )
}

// Agent Skills Antumi installs for its agents, a card each: what is installed and pinned where,
// what Antumi suggests that is not installed yet, and any other repository by its address.
export function SkillsSettingsSection({ discover = false }: { discover?: boolean } = {}) {
  const at = useHostPlace()
  const host = useHostKey()
  const perform = usePerform()
  const connected = useCore((s) => s.connection === 'connected')
  const searchSupported = useCore((s) => s.rpc?.features.includes('skills-search') ?? false)
  const managed = useCore((s) => s.rpc?.features.includes('skills-activation') ?? false)
  const localSupported = useCore((s) => s.rpc?.features.includes('skills-local') ?? false)
  const folderSupported = useCore((s) => s.rpc?.features.includes('skills-import-folder') ?? false)
  const base = useCore((s) => s.chatSettings?.knowledgeBase ?? null)
  const repos = useCore((s) => s.skillRepos)
  const productHelpEnabled = useCore((s) => s.chatSettings?.productHelpEnabled)
  const [savingProductHelp, setSavingProductHelp] = useState(false)
  // The library keeps every skill in git, so without it nothing can be added.
  const gitMissing = useGitMissing()
  const [recommended, setRecommended] = useState<RecommendedSkillRepo[] | null>(null)
  const [url, setUrl] = useState('')
  const [installing, setInstalling] = useState(false)
  const workbuddyPlugins = useWorkbuddyPluginsTab()
  const requested = useWindow((s) => s.settingsSection)
  const [tab, setTab] = useState<SkillTab>(discover ? 'recommended' : requested === WORKBUDDY_PLUGINS_TAB ? WORKBUDDY_PLUGINS_TAB : 'installed')
  useEffect(() => { if (!discover && requested === WORKBUDDY_PLUGINS_TAB) setTab(WORKBUDDY_PLUGINS_TAB) }, [requested, discover])
  const [managing, setManaging] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const tabLabelId = useId()
  const onManage = (id: string) => { setTab('installed'); if (managed) setManaging(id) }

  useEffect(() => {
    if (connected) void perform((rpc) => rpc.call('skills.recommended', {})).then((found) => setRecommended(found ?? []))
  }, [connected, perform])

  const install = async (event: FormEvent) => {
    event.preventDefault()
    if (installing || !url.trim()) return
    const existing = repos.find((repo) => skillRepositoryUrl(repo.url) === skillRepositoryUrl(url.trim()))
    if (existing) { onManage(existing.id); setUrl(''); return }
    if (!await askConfirm({
      title: t('SkillsSettingsSection.installFromAnotherRepository'),
      message: [t('SkillsSettingsSection.installsWholeRepository'), t('SkillsSettingsSection.installSafety')].join('\n'),
      confirm: t('SettingsPage.install')
    })) return
    setInstalling(true)
    try {
      const saved = await perform((rpc) => rpc.call('skills.install', { url: url.trim() }))
      if (saved) { setUrl(''); onManage(saved.id) }
    } finally {
      setInstalling(false)
    }
  }

  const importFolder = async () => {
    setInstalling(true)
    try {
      const saved = await perform(async (rpc) => {
        const path = await pickFolder(host, undefined, t('SkillsSettingsSection.chooseSkillFolder'))
        if (!path) return null
        const existing = repos.find((repo) => repo.url === path)
        if (existing) return existing
        if (!await askConfirm({
          title: t('SkillsSettingsSection.importFolder'),
          message: [path, t('SkillsSettingsSection.folderHint'), t('SkillsSettingsSection.installSafety')].join('\n'),
          confirm: t('SettingsPage.import')
        })) return null
        return rpc.call('skills.importFolder', { path })
      })
      if (saved) onManage(saved.id)
    } finally {
      setInstalling(false)
    }
  }

  if (!connected) return <p className="settings-empty">{t('ChatCommandSettings.connectToAntumiCoreToView')}</p>
  const suggested = recommended ?? []
  const tabs = skillAddTabs({ recommended: suggested.length > 0 || (discover && recommended === null), search: searchSupported, folder: folderSupported && canPickFolder() })
  const active = tab === 'installed' || (tab === 'local' && localSupported) || (tab === WORKBUDDY_PLUGINS_TAB && workbuddyPlugins) ? tab
    : activeSkillAddTab(tabs, tab === 'local' || tab === WORKBUDDY_PLUGINS_TAB ? tabs[0] ?? 'url' : tab)
  const current = repos.find((repo) => repo.id === managing)
  const fallback = knowledgeBaseSkillRefs(base)
  const installedLabel = repos.length > 0 ? t('SkillsSettingsSection.installed', { value1: repos.length }) : t('InstalledAgentsSettings.installed')
  const visible = repos.filter((repo) => [repo.plugin?.name, repo.id, repo.url, ...repo.skills.flatMap((skill) => [skill.name, skill.description])].some((value) => value?.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())))
  const labels = {
    recommended: t('AgentPicker.recommended'),
    search: t('SkillsSettingsSection.search'),
    url: t('SkillsSettingsSection.installFromAnotherRepository'),
    folder: t('SkillsSettingsSection.importFolder')
  }
  const tabOptions = tabs.map((value) => ({ value, label: labels[value] }))
  const showHelp = () => {
    const takers = AGENT_KINDS.filter((kind) => agentDescriptor(kind).capabilities.skills).map(agentLabel)
    const others = AGENT_KINDS.filter((kind) => !agentDescriptor(kind).capabilities.skills).map(agentLabel)
    const lines = [
      active === 'local' && t('SkillsSettingsSection.localIntro'),
      active === 'folder' && t('SkillsSettingsSection.folderHint'),
      active === 'url' && t('SkillsSettingsSection.onlyHttpsUrlsTheRepositoryMustContainSkills'),
      active === 'search' && t('SkillsSettingsSection.resultsFromSkillsShInstallsTheWholeRepository'),
      active === 'recommended' && t('SkillsSettingsSection.installsWholeRepository'),
      t('SkillsSettingsSection.pinnedToTheInstalledCommitPreviewChangesBefore'),
      takers.length > 0 && t('SkillsSettingsSection.supported', { value1: takers.join(t('labels.listSeparator')) }),
      others.length > 0 && t('SkillsSettingsSection.notSupportedYet', { value1: others.join(t('labels.listSeparator')) })
    ]
    void askConfirm({ title: t('SkillsSettingsSection.activationHelp'), message: lines.filter(Boolean).join('\n\n'), confirm: t('ConfigTransfer.close'), cancel: false })
  }
  return (
    <div className="skills-library">
      <div className="settings-skill-tabs">
        <span id={tabLabelId} hidden>{t('SkillsSettingsSection.skills')}</span>
        <Segmented<SkillTab> labelId={tabLabelId} value={active} options={[{ value: 'installed', label: installedLabel }, ...(localSupported ? [{ value: 'local' as const, label: t('SkillsSettingsSection.localTab', at) }] : []), ...tabOptions, ...(workbuddyPlugins ? [{ value: WORKBUDDY_PLUGINS_TAB, label: t('WorkbuddyPlugins.title') }] : [])]} onChange={setTab} />
        <button type="button" className="icon-button" aria-label={t('SkillsSettingsSection.activationHelp')} data-tooltip={t('SkillsSettingsSection.activationHelp')} aria-haspopup="dialog" onClick={showHelp}><InfoIcon /></button>
      </div>
      <div hidden={active !== 'installed'}>
      {productHelpEnabled !== undefined && (
        <SettingsGroup>
          <SettingsRow label={t('ProductHelp.setting')} description={t('ProductHelp.settingDescription')} control={(labelId) => (
            <Toggle labelId={labelId} checked={productHelpEnabled} disabled={savingProductHelp} onChange={(enabled) => {
              setSavingProductHelp(true)
              void setChatSettings(host, { productHelpEnabled: enabled }).finally(() => setSavingProductHelp(false))
            }} />
          )} />
        </SettingsGroup>
      )}
      <SettingsGroup>
        {repos.length === 0 ? <SettingsEmptyState icon={<BoltIcon />} title={t('SkillsSettingsSection.emptyTitle')} actions={<button type="button" className="button primary" onClick={() => setTab(tabs[0] ?? 'url')}>{tabOptions[0]?.label}</button>}>
          {t('SkillsSettingsSection.emptyHint')}
        </SettingsEmptyState> : (
          <>
          <div className="settings-list-toolbar"><input className="input" type="search" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t('SkillsSettingsSection.filterInstalled')} aria-label={t('SkillsSettingsSection.filterInstalled')} /></div>
          <p className="settings-list-count" role="status">{t('SkillsSettingsSection.filteredCount', { count: visible.length, total: repos.length })}</p>
          <ul className="market-grid">
            {visible.map((repo) => <SkillRepoSettings key={repo.id} repo={repo} managed={managed} fallback={fallback} onConfigure={() => onManage(repo.id)} />)}
          </ul>
          {visible.length === 0 && <div className="settings-filter-empty"><p>{t('SkillsSettingsSection.noMatchingSkillsFound')}</p><button type="button" className="button ghost" onClick={() => setFilter('')}>{t('SidebarSearch.clear')}</button></div>}
          </>
        )}
      </SettingsGroup>
      </div>
      {active === 'local' && <SettingsGroup><LocalSkillsList repos={repos} fallback={fallback} /></SettingsGroup>}
      {active === WORKBUDDY_PLUGINS_TAB && <SettingsGroup><WorkbuddyPlugins /></SettingsGroup>}
      <div hidden={active === 'installed' || active === 'local' || active === WORKBUDDY_PLUGINS_TAB}>
      <SettingsGroup>
        {gitMissing && (
          <p className="environment-fix">
            <span>{t('SkillsSettingsSection.needsGit')}</span>
            <GitInstallHint />
          </p>
        )}
        {active === 'recommended' && recommended === null && <progress aria-label={labels.recommended} />}
        {active === 'recommended' && recommended !== null && (
          <ul className="market-grid">
            {suggested.map((repo) => <SkillCard key={repo.url} repo={repo} installed={repos.find((each) => skillRepositoryUrl(each.url) === skillRepositoryUrl(repo.url))} canManage={managed} blocked={gitMissing} onManage={onManage} />)}
          </ul>
        )}
        {searchSupported && <div hidden={active !== 'search'}><SearchMarket repos={repos} canManage={managed} blocked={gitMissing} onManage={onManage} /></div>}
        {active === 'folder' && (
          <SettingsRow
            label={t('SkillsSettingsSection.chooseSkillFolder')}
            control={() => <button type="button" className="button primary" disabled={installing || gitMissing} onClick={() => void importFolder()}>{installing ? t('McpSettingsSection.importing') : t('ChatProjects.chooseFolder')}</button>}
          />
        )}
        {active === 'url' && (
          <form className="settings-skill-install" onSubmit={(event) => void install(event)}>
            <input className="input mono" type="url" pattern="https://.+" title={t('SkillsSettingsSection.onlyHttpsUrlsTheRepositoryMustContainSkills')} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://github.com/<owner>/<repo>" aria-label={t('SkillsSettingsSection.repositoryUrl')} spellCheck={false} autoComplete="off" />
            <button type="submit" className="button" disabled={installing || gitMissing || !url.trim()}>{installing ? t('SkillsSettingsSection.installing') : t('SettingsPage.install')}</button>
          </form>
        )}
      </SettingsGroup>
      </div>
      {managed && current && <SkillActivationDialog key={current.id} repo={current} repos={repos} fallback={fallback} onClose={() => setManaging(null)} onManage={setManaging} />}
    </div>
  )
}
