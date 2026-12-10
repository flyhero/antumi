import { useId, useRef, useState } from 'react'
import {
  CONFIG_TRANSFER_MAX_BYTES,
  type ConfigTransferCategory,
  type ConfigTransferBundle,
  type ConfigTransferImportResult,
  type ConfigTransferPathMapping,
  type ConfigTransferPreview,
  type ConfigTransferPreviewItem
} from '@antumi/protocol'
import { exportConfigTransfer, importConfigTransfer, previewConfigTransfer } from '../core-store'
import { pickFolder } from '../desktop-bridge'
import { t, tr } from '../i18n'
import { SettingsGroup } from './SettingsControls'
import { ArrowUpIcon, DownloadIcon } from './icons'

const CATEGORIES: readonly ConfigTransferCategory[] = ['agents', 'squads', 'discussionPresets', 'chatCommands', 'modelProviders', 'mcpServers']
const CATEGORY_LABEL = {
  agents: 'ConfigTransfer.categoryAgents',
  squads: 'ConfigTransfer.categorySquads',
  discussionPresets: 'ConfigTransfer.categoryDiscussionPresets',
  chatCommands: 'ConfigTransfer.categoryChatCommands',
  modelProviders: 'ConfigTransfer.categoryModelProviders',
  mcpServers: 'ConfigTransfer.categoryMcpServers'
} as const
const ACTION_LABEL = {
  create: 'ConfigTransfer.actionCreate',
  update: 'ConfigTransfer.actionUpdate',
  conflict: 'ConfigTransfer.actionConflict'
} as const
function skipReasonLabel(reason: string): string {
  switch (reason) {
    case 'conflict-kept': return t('ConfigTransfer.skipConflictKept')
    case 'needs-completion': return t('ConfigTransfer.skipNeedsCompletion')
    case 'path-missing': return t('ConfigTransfer.skipPathMissing')
    default: return t('ConfigTransfer.skipOther')
  }
}
const itemKey = (item: ConfigTransferPreviewItem) => `${item.category}:${item.sourceId}`
type ConflictChoice = 'keep' | 'overwrite'

// A new command has no prompt in the file: until one is typed here it is skipped, not added.
export function skipsForPrompt(item: ConfigTransferPreviewItem, prompt: string | undefined): boolean {
  return item.action === 'create' && item.needsPrompt && !prompt?.trim()
}

// What the summary line promises: an entry that will be skipped is not counted as an addition.
export function previewCounts(items: readonly ConfigTransferPreviewItem[], promptOf: (item: ConfigTransferPreviewItem) => string | undefined) {
  const counts = { create: 0, update: 0, conflict: 0, skip: 0 }
  for (const item of items) {
    if (item.skipReason || skipsForPrompt(item, promptOf(item))) counts.skip++
    else counts[item.action]++
  }
  return counts
}

export function ConfigTransferSettings() {
  const [categories, setCategories] = useState<ConfigTransferCategory[]>([...CATEGORIES])
  const [busy, setBusy] = useState<'export' | 'preview' | 'import' | 'folder' | null>(null)
  const [message, setMessage] = useState('')
  const [text, setText] = useState('')
  const [preview, setPreview] = useState<ConfigTransferPreview | null>(null)
  const [conflicts, setConflicts] = useState<Record<string, ConflictChoice>>({})
  const [paths, setPaths] = useState<Record<string, string>>({})
  const [reviewedPaths, setReviewedPaths] = useState<ConfigTransferPathMapping[]>([])
  // Prompts typed here for commands the file brought without one. They stay in this window and are
  // sent only with the confirmation; the export, the preview and its stored state never hold them.
  const [prompts, setPrompts] = useState<Record<string, string>>({})
  const [result, setResult] = useState<ConfigTransferImportResult | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const fileId = useId()

  const toggleCategory = (category: ConfigTransferCategory) => {
    setCategories((current) => current.includes(category) ? current.filter((each) => each !== category) : [...current, category])
  }

  const saveExport = (bundle: ConfigTransferBundle) => {
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `antumi-config-${new Date().toISOString().slice(0, 10)}.json`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  const runExport = async () => {
    if (busy || categories.length === 0) return
    setBusy('export')
    setMessage('')
    const bundle = await exportConfigTransfer(categories)
    setBusy(null)
    if (!bundle) return
    saveExport(bundle)
    setMessage(t('ConfigTransfer.exported'))
  }

  const mappings: ConfigTransferPathMapping[] = Object.entries(paths).flatMap(([from, path]) => {
    const to = path.trim()
    return to ? [{ from, to }] : []
  })
  const pathsChanged = JSON.stringify(mappings) !== JSON.stringify(reviewedPaths)
  const pathConflict = (item: ConfigTransferPreviewItem) => item.notes.some((note) => note.code === 'path-conflict')

  const refresh = async () => {
    if (!text || busy) return
    setBusy('preview')
    const found = await previewConfigTransfer(text, mappings)
    setBusy(null)
    if (!found) return
    setConflicts((current) => Object.fromEntries(found.items.flatMap((item) => {
      if (item.action !== 'conflict' || pathConflict(item)) return []
      const key = itemKey(item)
      const before = preview?.items.find((entry) => itemKey(entry) === key)
      return [[key, before?.action === 'conflict' && before.targetId === item.targetId ? current[key] ?? 'keep' : 'keep']]
    })))
    setPreview(found)
    setReviewedPaths(mappings)
  }

  const chooseFile = async (file: File) => {
    if (busy) return
    setResult(null)
    setMessage('')
    setPreview(null)
    setConflicts({})
    setPaths({})
    setReviewedPaths([])
    setPrompts({})
    setText('')
    if (file.size > CONFIG_TRANSFER_MAX_BYTES) { setMessage(t('ConfigTransfer.tooLarge')); return }
    setBusy('preview')
    const content = await file.text().catch(() => null)
    if (content === null) {
      setBusy(null)
      setMessage(t('ConfigTransfer.readFailed'))
      return
    }
    const found = await previewConfigTransfer(content)
    setBusy(null)
    if (!found) return
    setText(content)
    setPreview(found)
    setConflicts(Object.fromEntries(found.items.flatMap((item) => item.action === 'conflict' ? [[itemKey(item), 'keep' as const]] : [])))
    setPrompts({})
  }

  const pick = async (path: ConfigTransferPreview['paths'][number]) => {
    if (busy) return
    setBusy('folder')
    const picked = await pickFolder(undefined, t('ConfigTransfer.pathsTitle')).catch(() => null)
    setBusy(null)
    if (picked) setPaths((current) => ({ ...current, [path.path]: picked }))
  }

  const cancel = () => {
    setPreview(null)
    setText('')
    setConflicts({})
    setPaths({})
    setReviewedPaths([])
    setPrompts({})
    setResult(null)
  }

  const confirm = async () => {
    if (!preview || busy || pathsChanged || preview.items.some(pathConflict)) return
    setBusy('import')
    setMessage('')
    const chosen = preview.items.flatMap((item) => item.action === 'conflict'
      ? [{ category: item.category, sourceId: item.sourceId, choice: conflicts[itemKey(item)] ?? 'keep' }]
      : [])
    const completions = preview.items.flatMap((item) => {
      const prompt = prompts[itemKey(item)]?.trim()
      return item.needsPrompt && prompt ? [{ sourceId: item.sourceId, prompt }] : []
    })
    const imported = await importConfigTransfer({ token: preview.token, conflicts: chosen, pathMappings: reviewedPaths, completions })
    setBusy(null)
    if (!imported) return
    setResult(imported)
    setPreview(null)
    setText('')
    setConflicts({})
    setPaths({})
    setReviewedPaths([])
    setPrompts({})
  }

  // A new command with no prompt typed here is skipped, so it is not counted as an addition.
  const willSkip = (item: ConfigTransferPreviewItem) => Boolean(item.skipReason) || skipsForPrompt(item, prompts[itemKey(item)])
  const counts = preview ? previewCounts(preview.items, (item) => prompts[itemKey(item)]) : null

  return (
    <>
      <SettingsGroup title={t('ConfigTransfer.exportTitle')} icon={<ArrowUpIcon />}>
        <p className="settings-note">{t('ConfigTransfer.exportHint')}</p>
        <div className="settings-inline-actions config-transfer-categories">
          {CATEGORIES.map((category) => (
            <label key={category} className="mcp-agent">
              <input type="checkbox" checked={categories.includes(category)} onChange={() => toggleCategory(category)} />
              {t(CATEGORY_LABEL[category])}
            </label>
          ))}
        </div>
        <div className="settings-inline-actions">
          <button type="button" className="button primary" disabled={busy !== null || categories.length === 0} onClick={() => void runExport()}>
            {busy === 'export' ? t('ConfigTransfer.exporting') : t('ConfigTransfer.exportAction')}
          </button>
        </div>
      </SettingsGroup>

      <SettingsGroup title={t('ConfigTransfer.importTitle')} icon={<DownloadIcon />}>
        <p className="settings-note">{t('ConfigTransfer.importHint')}</p>
        <input
          ref={fileRef}
          id={fileId}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void chooseFile(file)
          }}
        />
        <div className="settings-inline-actions">
          <button type="button" className="button" disabled={busy !== null} onClick={() => fileRef.current?.click()}>
            {busy === 'preview' ? t('ConfigTransfer.reading') : t('ConfigTransfer.chooseFile')}
          </button>
        </div>

        {message && <p className="settings-status" role="status">{message}</p>}

        {preview && counts && (
          <div className="config-transfer-preview">
            <p className="settings-note">
              {tr('ConfigTransfer.previewSummary', { create: counts.create, update: counts.update, conflict: counts.conflict })}
              {counts.skip > 0 ? tr('ConfigTransfer.previewSkip', { skip: counts.skip }) : ''}
              {preview.source?.appVersion ? ` · Antumi ${preview.source.appVersion}` : ''}
            </p>
            {preview.notes.map((note, index) => <p key={`${note.code}-${index}`} className={note.code === 'detail' ? 'settings-note' : 'settings-note warning'}>{note.message}</p>)}
            {preview.items.length === 0 && <p className="settings-note">{t('ConfigTransfer.noItems')}</p>}
            <ul className="config-transfer-items">
              {preview.items.map((item) => {
                const key = itemKey(item)
                const skip = willSkip(item)
                return (
                  <li key={key} className="config-transfer-item">
                    <div className="settings-row-text">
                      <div className="settings-entry-title">
                        <span className="settings-row-label">{item.name}</span>
                        <span className="settings-state-pill">{t(CATEGORY_LABEL[item.category])}</span>
                        <span className="settings-state-pill" data-action={skip ? 'skip' : item.action}>{t(skip ? 'ConfigTransfer.actionSkip' : ACTION_LABEL[item.action])}</span>
                      </div>
                      {item.notes.map((note, index) => (
                        <p
                          key={`${note.code}-${index}`}
                          className={note.code === 'detail' ? 'settings-row-description' : 'settings-row-description warning'}
                          data-permission-warning={note.code === 'permission-change' ? '' : undefined}
                        >
                          {note.message}
                        </p>
                      ))}
                      {item.needsPrompt && (
                        <label className="config-transfer-prompt">
                          <span className="settings-row-description">{t('ConfigTransfer.commandPromptLabel')}</span>
                          <textarea
                            className="input"
                            value={prompts[key] ?? ''}
                            placeholder={t('ConfigTransfer.commandPromptPlaceholder')}
                            rows={3}
                            spellCheck={false}
                            onChange={(event) => setPrompts((current) => ({ ...current, [key]: event.target.value }))}
                          />
                          {skipsForPrompt(item, prompts[key]) && <span className="settings-row-description warning">{t('ConfigTransfer.commandPromptSkip')}</span>}
                        </label>
                      )}
                    </div>
                    {item.action === 'conflict' && !item.skipReason && !pathConflict(item) && (
                      <div className="config-transfer-conflict">
                        <label className="mcp-agent">
                          <input type="radio" checked={(conflicts[key] ?? 'keep') === 'keep'} onChange={() => setConflicts((current) => ({ ...current, [key]: 'keep' }))} />
                          {t('ConfigTransfer.keepLocal')}
                        </label>
                        <label className="mcp-agent">
                          <input type="radio" checked={conflicts[key] === 'overwrite'} onChange={() => setConflicts((current) => ({ ...current, [key]: 'overwrite' }))} />
                          {t('ConfigTransfer.overwrite')}
                        </label>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
            {preview.paths.length > 0 && (
              <div className="config-transfer-paths">
                <p className="settings-note">{t('ConfigTransfer.pathsTitle')}</p>
                {preview.paths.map((path) => {
                  const key = `${path.category}:${path.sourceId}:${path.path}`
                  return (
                    <div key={key} className="config-transfer-path">
                      <div className="settings-row-text">
                        <span className="settings-row-label mono">{path.path}</span>{' '}
                        <span className="settings-row-description">{t(CATEGORY_LABEL[path.category])} · {path.ownerName} · {path.known ? t('ConfigTransfer.pathKnown') : t('ConfigTransfer.pathUnknown')}</span>
                        {path.blankEffect && <span className="settings-row-description warning"> · {path.blankEffect}</span>}
                      </div>
                      <div className="settings-inline-actions">
                        <input
                          className="input mono"
                          value={Object.hasOwn(paths, path.path) ? paths[path.path] : ''}
                          placeholder={t('ConfigTransfer.pathPlaceholder')}
                          onChange={(event) => setPaths((current) => ({ ...current, [path.path]: event.target.value }))}
                          disabled={busy !== null}
                          spellCheck={false}
                        />
                        <button type="button" className="button" disabled={busy !== null} onClick={() => void pick(path)}>
                          {t('ConfigTransfer.chooseFolder')}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
            {pathsChanged && <p className="settings-note">{t('ConfigTransfer.refreshPathHint')}</p>}
            <div className="settings-inline-actions">
              <button type="button" className="button" disabled={busy !== null} onClick={() => void refresh()}>
                {t('ConfigTransfer.refreshPreview')}
              </button>
              <button type="button" className="button primary" disabled={busy !== null || pathsChanged || preview.items.some(pathConflict)} onClick={() => void confirm()}>
                {busy === 'import' ? t('ConfigTransfer.importing') : t('ConfigTransfer.confirmImport')}
              </button>
              <button type="button" className="button ghost" disabled={busy !== null} onClick={cancel}>{t('ConfigTransfer.cancel')}</button>
            </div>
          </div>
        )}

        {result && (
          <div className="config-transfer-result">
            <p className="settings-status" role="status">
              {tr('ConfigTransfer.importSummary', { imported: result.imported.length, skipped: result.skipped.length, failed: result.failed.length })}
            </p>
            {result.notes.map((note, index) => <p key={`${note.code}-${index}`} className="settings-note warning">{note.message}</p>)}
            {result.skipped.map((item) => (
              <p key={`skip:${item.category}:${item.sourceId}`} className="settings-note">
                {t(CATEGORY_LABEL[item.category])} · {item.name ?? item.sourceId}：{skipReasonLabel(item.reason)}
              </p>
            ))}
            {result.failed.map((item) => <p key={`fail:${item.category}:${item.sourceId}`} className="settings-note warning">{t(CATEGORY_LABEL[item.category])} · {item.name ?? item.sourceId}：{item.error}</p>)}
            <div className="settings-inline-actions">
              <button type="button" className="button ghost" onClick={() => setResult(null)}>{t('ConfigTransfer.close')}</button>
            </div>
          </div>
        )}
      </SettingsGroup>
    </>
  )
}
