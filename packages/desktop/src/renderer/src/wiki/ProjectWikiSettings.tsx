import { useEffect, useMemo, useState } from 'react'
import {
  DEFAULT_WIKI_AUTO_THRESHOLDS,
  WIKI_DAILY_AUTO_LIMIT_DEFAULT,
  WIKI_DAILY_AUTO_LIMIT_UNLIMITED,
  WIKI_MAX_PAGES_DEFAULT,
  resolveWikiAutomationMode,
  type WikiAutomationMode,
  type WikiDensity
} from '@antumi/protocol'
import { askConfirmWithOption } from '../confirm-dialog'
import { perform, setChatSettings, setSettingsOpen, useCore } from '../core-store'
import { canPickFolder, canRevealFile, pickFolder, revealFile } from '../desktop-bridge'
import { t } from '../i18n'
import { projectName } from '../components/ProjectPicker'
import { ProjectIcon } from '../components/ProjectIcon'
import { Resettable, Segmented, SettingsGroup, SettingsRow, Stepper, Toggle } from '../components/SettingsControls'
import { BookIcon, ChevronDownIcon, FolderIcon, PlusIcon } from '../components/icons'
import { WikiModelPicker } from './WikiModelPicker'
import {
  findWikiProject,
  openProjectWikiPanel,
  projectAutomationOverrideOf,
  setWikiProjectConfig,
  setWikiStorageDir,
  syncWikiFromCore,
  updateWikiGlobalSettings,
  useWikiStore,
  useWikiSupported,
  useWikiV2Supported
} from './wiki-store'
import './wiki.css'

export function ProjectWikiSettings() {
  const connected = useCore((s) => s.connection === 'connected')
  const rpc = useCore((s) => s.rpc)
  const chatSettings = useCore((s) => s.chatSettings)
  const supported = useWikiSupported()
  const v2Supported = useWikiV2Supported()
  const enabled = Boolean(chatSettings?.wikiEnabled)
  const settings = useWikiStore((s) => s.settings)
  const projects = useWikiStore((s) => s.projects)
  const loaded = useWikiStore((s) => s.loaded)
  const [recentProjects, setRecentProjects] = useState<string[]>([])
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const [storageBusy, setStorageBusy] = useState(false)
  const [storageNotice, setStorageNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!connected || !rpc || !supported || !enabled) return
    if (!loaded) void syncWikiFromCore(rpc, true)
    void perform((conn) => conn.call('projects.recent', {})).then((found) => {
      if (found) setRecentProjects(found)
    })
  }, [connected, enabled, loaded, rpc, supported])

  const combinedProjects = useMemo(() => {
    const paths = new Map<string, string>()
    for (const p of projects) paths.set(p.repoKey, p.projectPath)
    for (const recent of recentProjects) {
      if (!findWikiProject(projects, recent) && !paths.has(recent)) paths.set(recent, recent)
    }
    return [...paths.values()]
  }, [projects, recentProjects])

  const addFolder = async () => {
    const picked = await pickFolder()
    if (!picked) return
    await setWikiProjectConfig({ projectPath: picked, enabled: true })
  }

  if (!connected) return <p className="settings-empty">{t('ChatCommandSettings.connectToAntumiCoreToView')}</p>
  if (!supported) return <p className="settings-empty">{t('ProjectWiki.coreUnsupported')}</p>
  if (!chatSettings) return <p className="settings-empty">{t('DashboardPanel.loading')}</p>

  const densityOptions: readonly { value: WikiDensity; label: string }[] = [
    { value: 'compact', label: t('ProjectWiki.densityCompact') },
    { value: 'illustrated', label: t('ProjectWiki.densityIllustrated') }
  ]
  const automationOptions: readonly { value: WikiAutomationMode; label: string }[] = [
    { value: 'auto', label: t('ProjectWiki.automationAuto') },
    { value: 'review', label: t('ProjectWiki.automationReview') },
    { value: 'manual', label: t('ProjectWiki.automationManual') }
  ]

  const globalAutomationMode = resolveWikiAutomationMode({
    defaultAutomationMode: settings.defaultAutomationMode,
    defaultAutoMaintain: settings.defaultAutoMaintain,
    defaultWritePolicy: settings.defaultWritePolicy
  })
  const thresholds = settings.autoThresholds

  const setGlobalAutomationMode = (mode: WikiAutomationMode) => {
    void updateWikiGlobalSettings({
      defaultAutomationMode: mode,
      defaultWritePolicy: mode === 'auto' ? 'auto-fact' : 'draft',
      defaultAutoMaintain: mode === 'manual' ? 'off' : 'on-edit'
    })
  }

  const isCustomStorageDir = Boolean(
    settings.storageDir &&
    settings.defaultStorageDir &&
    settings.storageDir.toLowerCase() !== settings.defaultStorageDir.toLowerCase()
  )

  const changeStorageDir = async () => {
    if (!canPickFolder() || storageBusy) return
    const picked = await pickFolder(settings.storageDir, t('ProjectWiki.storageDirPickTitle'))
    if (!picked) return
    if (settings.storageDir && picked.toLowerCase() === settings.storageDir.toLowerCase()) return
    const confirmed = await askConfirmWithOption({
      title: t('ProjectWiki.storageDirChangeTitle'),
      message: t('ProjectWiki.storageDirConfirmMessage', { path: picked }),
      option: { label: t('ProjectWiki.storageDirMigrateOption'), checked: true },
      confirm: t('ProjectWiki.storageDirConfirmAction')
    })
    if (!confirmed) return
    setStorageBusy(true)
    setStorageNotice(null)
    try {
      const res = await setWikiStorageDir(picked, confirmed.option)
      if (res) {
        setStorageNotice(res.migrated
          ? t('ProjectWiki.storageDirSwitchedMigrated', { path: res.storageDir })
          : t('ProjectWiki.storageDirSwitchedOnly', { path: res.storageDir }))
      }
    } finally {
      setStorageBusy(false)
    }
  }

  const resetStorageDir = async () => {
    if (!settings.defaultStorageDir || !isCustomStorageDir || storageBusy) return
    const confirmed = await askConfirmWithOption({
      title: t('ProjectWiki.storageDirResetTitle'),
      message: t('ProjectWiki.storageDirConfirmMessage', { path: settings.defaultStorageDir }),
      option: { label: t('ProjectWiki.storageDirMigrateOption'), checked: true },
      confirm: t('ProjectWiki.storageDirConfirmAction')
    })
    if (!confirmed) return
    setStorageBusy(true)
    setStorageNotice(null)
    try {
      const res = await setWikiStorageDir(null, confirmed.option)
      if (res) {
        setStorageNotice(res.migrated
          ? t('ProjectWiki.storageDirSwitchedMigrated', { path: res.storageDir })
          : t('ProjectWiki.storageDirSwitchedOnly', { path: res.storageDir }))
      }
    } finally {
      setStorageBusy(false)
    }
  }

  return (
    <>
      <SettingsGroup>
        <SettingsRow
          label={t('ProjectWiki.enableGlobal')}
          description={t('ProjectWiki.enableGlobalDescription')}
          control={(labelId) => (
            <Toggle
              labelId={labelId}
              checked={enabled}
              onChange={(next) => {
                void setChatSettings({ wikiEnabled: next }).then(() => {
                  if (rpc) void syncWikiFromCore(rpc, next)
                })
              }}
            />
          )}
        />
      </SettingsGroup>

      {enabled && (
        <>
          <SettingsGroup title={t('ProjectWiki.defaultsGroup')}>
            <SettingsRow
              label={t('ProjectWiki.defaultModel')}
              description={t('ProjectWiki.defaultModelDescription')}
              control={() => (
                <WikiModelPicker
                  value={settings.defaultModel}
                  onChange={(next) => {
                    if (next) void updateWikiGlobalSettings({ defaultModel: next })
                  }}
                />
              )}
            />
            <SettingsRow
              label={t('ProjectWiki.defaultDensity')}
              description={t('ProjectWiki.defaultDensityDescription')}
              control={(labelId) => (
                <Segmented<WikiDensity>
                  labelId={labelId}
                  value={settings.defaultDensity}
                  options={densityOptions}
                  onChange={(defaultDensity) => void updateWikiGlobalSettings({ defaultDensity })}
                />
              )}
            />
            <SettingsRow
              label={t('ProjectWiki.automationModeLabel')}
              description={t('ProjectWiki.automationModeDesc')}
              control={(labelId) => (
                <Segmented<WikiAutomationMode>
                  labelId={labelId}
                  value={globalAutomationMode}
                  options={automationOptions}
                  onChange={setGlobalAutomationMode}
                />
              )}
            />
            {settings.storageDir && (
              <div className="wiki-storage-setting">
                <div className="wiki-action-text">
                  <span className="wiki-settings-project-name">
                    {t('ProjectWiki.storageDirLabel')}
                    {!isCustomStorageDir && <span className="wiki-pill">{t('ProjectWiki.storageDirDefaultTag')}</span>}
                  </span>
                  <span className="wiki-field-desc">{t('ProjectWiki.storageDirDesc')}</span>
                </div>
                <div className="wiki-path-box mono" title={settings.storageDir}>{settings.storageDir}</div>
                <div className="wiki-button-bar">
                  {canPickFolder() && (
                    <button
                      type="button"
                      className="wiki-btn-subtle"
                      disabled={storageBusy}
                      onClick={() => void changeStorageDir()}
                    >
                      <FolderIcon /> {t('ProjectWiki.storageDirChange')}
                    </button>
                  )}
                  {canRevealFile() && (
                    <button
                      type="button"
                      className="wiki-btn-subtle"
                      disabled={storageBusy}
                      onClick={() => void revealFile([settings.storageDir!])}
                    >
                      {t('ProjectWiki.openStorageFolder')}
                    </button>
                  )}
                  {isCustomStorageDir && (
                    <button
                      type="button"
                      className="wiki-btn-subtle"
                      disabled={storageBusy}
                      onClick={() => void resetStorageDir()}
                    >
                      {t('ProjectWiki.storageDirReset')}
                    </button>
                  )}
                </div>
                {storageNotice && <span className="wiki-field-desc">{storageNotice}</span>}
              </div>
            )}
            <details className="wiki-advanced-details">
              <summary className="wiki-advanced-summary">{t('ProjectWiki.advancedThresholds')}</summary>
              <div className="wiki-advanced-body">
                {v2Supported && (
                  <>
                    <SettingsRow
                      label={t('ProjectWiki.maxPagesPerProject')}
                      description={t('ProjectWiki.maxPagesPerProjectDesc')}
                      control={(labelId) => (
                        <Resettable
                          changed={settings.maxPagesPerProject !== WIKI_MAX_PAGES_DEFAULT}
                          label={t('ProjectWiki.maxPagesPerProject')}
                          onReset={() => void updateWikiGlobalSettings({ maxPagesPerProject: WIKI_MAX_PAGES_DEFAULT })}
                        >
                          <Stepper
                            labelId={labelId}
                            value={settings.maxPagesPerProject}
                            min={10}
                            max={80}
                            unit={t('ProjectWiki.unitPages')}
                            onChange={(maxPagesPerProject) => void updateWikiGlobalSettings({ maxPagesPerProject })}
                          />
                        </Resettable>
                      )}
                    />
                    <SettingsRow
                      label={t('ProjectWiki.dailyAutoLimit')}
                      description={t('ProjectWiki.dailyAutoLimitDesc')}
                      control={(labelId) => (
                        <Resettable
                          changed={settings.dailyAutoLimit !== WIKI_DAILY_AUTO_LIMIT_DEFAULT}
                          label={t('ProjectWiki.dailyAutoLimit')}
                          onReset={() => void updateWikiGlobalSettings({ dailyAutoLimit: WIKI_DAILY_AUTO_LIMIT_DEFAULT })}
                        >
                          <div className="wiki-limit-control">
                            <Segmented<'limited' | 'unlimited'>
                              labelId={labelId}
                              value={settings.dailyAutoLimit === WIKI_DAILY_AUTO_LIMIT_UNLIMITED ? 'unlimited' : 'limited'}
                              options={[
                                { value: 'limited', label: t('ProjectWiki.dailyAutoLimitLimited') },
                                { value: 'unlimited', label: t('ProjectWiki.dailyAutoLimitUnlimited') }
                              ]}
                              onChange={(mode) => void updateWikiGlobalSettings({
                                dailyAutoLimit: mode === 'unlimited' ? WIKI_DAILY_AUTO_LIMIT_UNLIMITED : WIKI_DAILY_AUTO_LIMIT_DEFAULT
                              })}
                            />
                            {settings.dailyAutoLimit > WIKI_DAILY_AUTO_LIMIT_UNLIMITED && (
                              <Stepper
                                labelId={labelId}
                                value={settings.dailyAutoLimit}
                                min={1}
                                max={50}
                                unit={t('ProjectWiki.unitRunsPerDay')}
                                onChange={(dailyAutoLimit) => void updateWikiGlobalSettings({ dailyAutoLimit })}
                              />
                            )}
                          </div>
                        </Resettable>
                      )}
                    />
                  </>
                )}
                <SettingsRow
                  label={t('ProjectWiki.thresholdEditedFiles')}
                  description={t('ProjectWiki.thresholdEditedFilesDesc')}
                  control={(labelId) => (
                    <Resettable
                      changed={thresholds.minEditedFiles !== DEFAULT_WIKI_AUTO_THRESHOLDS.minEditedFiles}
                      label={t('ProjectWiki.thresholdEditedFiles')}
                      onReset={() => void updateWikiGlobalSettings({ autoThresholds: { minEditedFiles: DEFAULT_WIKI_AUTO_THRESHOLDS.minEditedFiles } })}
                    >
                      <Stepper
                        labelId={labelId}
                        value={thresholds.minEditedFiles}
                        min={1}
                        max={20}
                        unit={t('ProjectWiki.unitFiles')}
                        onChange={(minEditedFiles) => void updateWikiGlobalSettings({ autoThresholds: { minEditedFiles } })}
                      />
                    </Resettable>
                  )}
                />
                <SettingsRow
                  label={t('ProjectWiki.thresholdReadFiles')}
                  description={t('ProjectWiki.thresholdReadFilesDesc')}
                  control={(labelId) => (
                    <Resettable
                      changed={thresholds.minReadFilesPerTurn !== DEFAULT_WIKI_AUTO_THRESHOLDS.minReadFilesPerTurn}
                      label={t('ProjectWiki.thresholdReadFiles')}
                      onReset={() => void updateWikiGlobalSettings({ autoThresholds: { minReadFilesPerTurn: DEFAULT_WIKI_AUTO_THRESHOLDS.minReadFilesPerTurn } })}
                    >
                      <Stepper
                        labelId={labelId}
                        value={thresholds.minReadFilesPerTurn}
                        min={1}
                        max={30}
                        unit={t('ProjectWiki.unitFiles')}
                        onChange={(minReadFilesPerTurn) => void updateWikiGlobalSettings({ autoThresholds: { minReadFilesPerTurn } })}
                      />
                    </Resettable>
                  )}
                />
                <SettingsRow
                  label={t('ProjectWiki.thresholdReadSessions')}
                  description={t('ProjectWiki.thresholdReadSessionsDesc')}
                  control={(labelId) => (
                    <Resettable
                      changed={thresholds.minReadSessions !== DEFAULT_WIKI_AUTO_THRESHOLDS.minReadSessions}
                      label={t('ProjectWiki.thresholdReadSessions')}
                      onReset={() => void updateWikiGlobalSettings({ autoThresholds: { minReadSessions: DEFAULT_WIKI_AUTO_THRESHOLDS.minReadSessions } })}
                    >
                      <Stepper
                        labelId={labelId}
                        value={thresholds.minReadSessions}
                        min={1}
                        max={20}
                        unit={t('ProjectWiki.unitSessions')}
                        onChange={(minReadSessions) => void updateWikiGlobalSettings({ autoThresholds: { minReadSessions } })}
                      />
                    </Resettable>
                  )}
                />
                <SettingsRow
                  label={t('ProjectWiki.thresholdHeatScore')}
                  description={t('ProjectWiki.thresholdHeatScoreDesc')}
                  control={(labelId) => (
                    <Resettable
                      changed={thresholds.minHeatScore !== DEFAULT_WIKI_AUTO_THRESHOLDS.minHeatScore}
                      label={t('ProjectWiki.thresholdHeatScore')}
                      onReset={() => void updateWikiGlobalSettings({ autoThresholds: { minHeatScore: DEFAULT_WIKI_AUTO_THRESHOLDS.minHeatScore } })}
                    >
                      <Stepper
                        labelId={labelId}
                        value={thresholds.minHeatScore}
                        min={2}
                        max={50}
                        unit={t('ProjectWiki.unitPoints')}
                        onChange={(minHeatScore) => void updateWikiGlobalSettings({ autoThresholds: { minHeatScore } })}
                      />
                    </Resettable>
                  )}
                />
              </div>
            </details>
          </SettingsGroup>

          <SettingsGroup title={t('ProjectWiki.projectsGroup')}>
            <p className="settings-note">{t('ProjectWiki.projectsGroupDescription')}</p>
            <div className="wiki-settings-projects">
              {combinedProjects.length === 0 ? (
                <p className="settings-empty">{t('ProjectWiki.noProjectsYet')}</p>
              ) : (
                combinedProjects.map((projectPath) => {
                  const config = findWikiProject(projects, projectPath)
                  const isOn = config?.enabled ?? false
                  const expanded = expandedKey === projectPath
                  const projectAutoValue: 'inherit' | WikiAutomationMode = projectAutomationOverrideOf(config)

                  return (
                    <div key={projectPath} className="wiki-settings-project-card">
                      <div className="wiki-settings-project-row">
                        <ProjectIcon path={projectPath} />
                        <div className="wiki-settings-project-info">
                          <span className="wiki-settings-project-name">
                            {projectName(projectPath)}
                            {config && isOn && (
                              <span className="wiki-pill">
                                {t('ProjectWiki.projectCounts', {
                                  pages: config.pageCount,
                                  stale: config.staleCount,
                                  drafts: config.pendingDraftCount
                                })}
                              </span>
                            )}
                            {config && isOn && config.autoPausedReason && (
                              <span className="wiki-pill" data-tone="stale" title={config.autoPausedReason}>
                                {t('ProjectWiki.autoPausedBadge')}
                              </span>
                            )}
                            {config && isOn && config.lastError && (
                              <span className="wiki-pill" data-tone="danger" title={config.lastError.message}>
                                {t('ProjectWiki.lastErrorBadge')}
                              </span>
                            )}
                          </span>
                          <span className="wiki-settings-project-path mono" title={projectPath}>{projectPath}</span>
                        </div>
                        <div className="wiki-settings-project-meta">
                          {isOn && (
                            <>
                              <button
                                type="button"
                                className="wiki-btn-subtle"
                                onClick={() => {
                                  setSettingsOpen(false)
                                  openProjectWikiPanel(projectPath)
                                }}
                              >
                                <BookIcon /> {t('ProjectWiki.openWiki')}
                              </button>
                              <button
                                type="button"
                                className="tool-button"
                                aria-expanded={expanded}
                                aria-label={t('ProjectWiki.projectOverrides')}
                                onClick={() => setExpandedKey(expanded ? null : projectPath)}
                              >
                                <ChevronDownIcon />
                              </button>
                            </>
                          )}
                          <Toggle
                            labelId={`wiki-proj-${projectPath}`}
                            checked={isOn}
                            onChange={(next) => void setWikiProjectConfig({ projectPath, enabled: next })}
                          />
                        </div>
                      </div>
                      {isOn && expanded && (
                        <div className="wiki-settings-project-overrides">
                          <div className="wiki-override-row">
                            <span className="wiki-override-label">{t('ProjectWiki.summaryModel')}</span>
                            <WikiModelPicker
                              value={config?.model ?? null}
                              allowInherit
                              onChange={(model) => void setWikiProjectConfig({ projectPath, model })}
                            />
                          </div>
                          <div className="wiki-override-row">
                            <span className="wiki-override-label">{t('ProjectWiki.density')}</span>
                            <Segmented<'inherit' | WikiDensity>
                              labelId={`wiki-density-${projectPath}`}
                              value={config?.density ?? 'inherit'}
                              options={[
                                { value: 'inherit', label: t('ProjectWiki.inheritGlobal') },
                                ...densityOptions
                              ]}
                              onChange={(picked) => void setWikiProjectConfig({
                                projectPath,
                                density: picked === 'inherit' ? null : picked
                              })}
                            />
                          </div>
                          <div className="wiki-override-row">
                            <span className="wiki-override-label">{t('ProjectWiki.automationModeLabel')}</span>
                            <Segmented<'inherit' | WikiAutomationMode>
                              labelId={`wiki-auto-${projectPath}`}
                              value={projectAutoValue}
                              options={[
                                { value: 'inherit', label: t('ProjectWiki.inheritGlobal') },
                                ...automationOptions
                              ]}
                              onChange={(picked) => void setWikiProjectConfig({
                                projectPath,
                                automationMode: picked === 'inherit' ? null : picked,
                                writePolicy: picked === 'inherit' ? null : (picked === 'auto' ? 'auto-fact' : 'draft'),
                                autoMaintain: picked === 'inherit' ? null : (picked === 'manual' ? 'off' : 'on-edit')
                              })}
                            />
                          </div>
                          {config?.autoPausedReason && (
                            <div className="wiki-override-row">
                              <span className="wiki-override-label">{t('ProjectWiki.autoPausedBanner', { reason: config.autoPausedReason })}</span>
                              <button
                                type="button"
                                className="wiki-btn-subtle"
                                onClick={() => void setWikiProjectConfig({ projectPath, resumeAuto: true })}
                              >
                                {t('ProjectWiki.resumeAutoButton')}
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>
            {canPickFolder() && (
              <p className="settings-note">
                <button type="button" className="button" onClick={() => void addFolder()}>
                  <PlusIcon /> {t('ProjectWiki.addProjectFolder')}
                </button>
              </p>
            )}
          </SettingsGroup>
        </>
      )}
    </>
  )
}
