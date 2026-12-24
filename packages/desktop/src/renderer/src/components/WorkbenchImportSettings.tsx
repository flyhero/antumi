import { useEffect, useId, useState } from 'react'
import type { Workbench, WorkbenchImportResult, WorkbenchPreview, WorkbenchProject } from '@antumi/protocol'
import { t } from '../i18n'
import { selectConversation, useCore, useHostKey, usePerform } from '../core-store'
import { labelValue } from '../text-punctuation'
import { CheckIcon, ChevronRightIcon } from './icons'
import { importSessions, keyOf, selectable, SessionImportRow } from './SessionImportSettings'
import { SettingsRow } from './SettingsControls'
import { Spinner } from './Spinner'

type Outcome = Pick<WorkbenchImportResult, 'failed'> & { projects: number; setups: number; sessions: number; firstConversation: string | null }

// One set for all three kinds of choice, so a project, its setup and its sessions tick alike.
const projectKey = (project: WorkbenchProject) => `project:${project.path}`
const setupKey = (project: WorkbenchProject) => `setup:${project.path}`
const setupSelectable = (project: WorkbenchProject) => project.setup !== null && project.setup.problem === null

// Read only when asked: a folder that is there says nothing about whether the user wants it opened.
export function WorkbenchImportSettings() {
  const host = useHostKey()
  const perform = usePerform()
  const connected = useCore((s) => s.connection === 'connected')
  const [workbenches, setWorkbenches] = useState<Workbench[] | null>(null)
  const [open, setOpen] = useState<Workbench | null>(null)
  const [preview, setPreview] = useState<WorkbenchPreview | null>(null)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState<'reading' | 'importing' | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)

  useEffect(() => {
    if (connected) void perform((rpc) => rpc.call('workbenchImports.detect', {})).then((found) => setWorkbenches(found ?? []))
  }, [connected, perform])

  const read = async (workbench: Workbench) => {
    setBusy('reading')
    setOutcome(null)
    const found = await perform((rpc) => rpc.call('workbenchImports.preview', { id: workbench.id }))
    setBusy(null)
    if (!found) return
    setOpen(workbench)
    setPreview(found)
    setExpanded(new Set())
    // Sessions may run to hundreds and a setup is written into the project: those the user picks.
    setChosen(new Set(found.projects.filter((project) => project.status === 'new').map(projectKey)))
  }

  const toggle = (keys: readonly string[], on: boolean) => {
    setOutcome(null)
    setChosen((current) => {
      const next = new Set(current)
      keys.forEach((key) => (on ? next.add(key) : next.delete(key)))
      return next
    })
  }

  const projects = preview?.projects ?? []
  const pickedProjects = projects.filter((project) => project.status === 'new' && chosen.has(projectKey(project)))
  const pickedSetups = projects.filter((project) => setupSelectable(project) && chosen.has(setupKey(project)))
  const available = projects.flatMap((project) => project.sessions).filter(selectable)
  const pickedSessions = available.filter((session) => chosen.has(keyOf(session)))
  const picked = pickedProjects.length + pickedSetups.length + pickedSessions.length

  const submit = async () => {
    if (!open || !picked || busy) return
    setBusy('importing')
    const result = await perform((rpc) => rpc.call('workbenchImports.import', { id: open.id, projects: pickedProjects.map((project) => project.path), setups: pickedSetups.map((project) => project.path) }))
    if (result) {
      const { completed, conversations } = await importSessions(host, pickedSessions)
      const refreshed = await perform((rpc) => rpc.call('workbenchImports.preview', { id: open.id }))
      if (refreshed) setPreview(refreshed)
      // What did not come in stays ticked, to be tried again.
      setChosen(new Set(pickedSessions.map(keyOf).filter((key) => !completed.has(key))))
      setOutcome({ projects: result.projects.length, setups: result.setups.length, failed: result.failed, sessions: conversations.length, firstConversation: conversations[0]?.id ?? null })
    }
    setBusy(null)
  }

  if (!connected) return <p className="settings-empty">{t('ChatCommandSettings.connectToAntumiCoreToView')}</p>
  return (
    <>
      <p className="settings-note">{t('WorkbenchImport.note')}</p>
      {workbenches?.length === 0 && <p className="settings-empty">{t('WorkbenchImport.none')}</p>}
      {workbenches?.map((workbench) => (
        <SettingsRow key={workbench.id} label={workbench.name} description={<span className="mono">{workbench.directory}</span>}
          control={() => (
            <button type="button" className="button" disabled={busy !== null} onClick={() => void read(workbench)}>
              {busy === 'reading' && <Spinner />}{t(open?.id === workbench.id ? 'WorkbenchImport.readAgain' : 'WorkbenchImport.read')}
            </button>
          )} />
      ))}
      {open && preview && (
        <>
          {preview.unread.length > 0 && <p className="settings-note" role="alert">{t('WorkbenchImport.unread', { name: open.name, files: preview.unread.join(', ') })}</p>}
          {preview.remote > 0 && <p className="settings-note">{t('WorkbenchImport.remote', { count: preview.remote })}</p>}
          {projects.length === 0 ? preview.unread.length === 0 && <p className="settings-empty">{t('WorkbenchImport.noProjects', { name: open.name })}</p> : (
            <>
              <div className="session-import-list-actions">
                <span className="session-import-summary">{t('WorkbenchImport.summary', { name: open.name, projects: projects.length, sessions: projects.reduce((sum, project) => sum + project.sessions.length, 0) })}</span>
                {available.length > 0 && (
                  <button type="button" className="button ghost" disabled={busy !== null || pickedSessions.length === available.length} onClick={() => toggle(available.map(keyOf), true)}>{t('WorkbenchImport.selectAllSessions')}</button>
                )}
              </div>
              {projects.map((project) => (
                <WorkbenchProjectGroup key={project.path} project={project} chosen={chosen} busy={busy !== null} toggle={toggle} expanded={expanded.has(project.path)}
                  onExpand={() => setExpanded((current) => {
                    const next = new Set(current)
                    if (!next.delete(project.path)) next.add(project.path)
                    return next
                  })} />
              ))}
              {outcome?.failed.map(({ path, message }) => <p key={path} className="settings-note" role="alert">{labelValue(path, message)}</p>)}
              <div className="session-import-actions">
                <span className="session-import-summary" aria-live="polite">
                  {outcome && <span className="session-import-result"><CheckIcon />{t('WorkbenchImport.done', { projects: outcome.projects, setups: outcome.setups, sessions: outcome.sessions })}</span>}
                  {(picked > 0 || !outcome) && <span>{t('WorkbenchImport.selected', { projects: pickedProjects.length, setups: pickedSetups.length, sessions: pickedSessions.length })}</span>}
                </span>
                {outcome?.firstConversation && busy === null && <button type="button" className="button" onClick={() => selectConversation(outcome.firstConversation)}>{t('SessionImportSettings.open')}</button>}
                <button type="button" className="button primary" disabled={!picked || busy !== null} onClick={() => void submit()}>
                  {busy === 'importing' ? <><Spinner />{t('SessionImportSettings.importing')}</> : t('WorkbenchImport.import')}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </>
  )
}

export function WorkbenchProjectGroup({ project, chosen, busy, expanded, toggle, onExpand }: {
  project: WorkbenchProject
  chosen: ReadonlySet<string>
  busy: boolean
  expanded: boolean
  toggle: (keys: readonly string[], on: boolean) => void
  onExpand: () => void
}) {
  const listId = useId()
  const { setup, sessions } = project
  const available = sessions.filter(selectable).map(keyOf)
  const selected = available.filter((key) => chosen.has(key)).length
  const all = available.length > 0 && selected === available.length
  const isNew = project.status === 'new'
  return (
    <section className="session-import-group">
      <div className="session-import-folder">
        <input type="checkbox" checked={isNew && chosen.has(projectKey(project))} disabled={!isNew || busy} onChange={(event) => toggle([projectKey(project)], event.target.checked)}
          aria-label={t('WorkbenchImport.selectProject', { name: project.name })} />
        <button type="button" className="session-import-folder-toggle" aria-expanded={expanded} aria-controls={listId} disabled={!setup && sessions.length === 0} onClick={onExpand}>
          <ChevronRightIcon />
          <span className="settings-project-name">{project.name}</span>
          <span className="settings-project-path mono" title={project.path}>{project.path}</span>
          {project.status === 'added' && <span className="session-import-badge">{t('WorkbenchImport.added')}</span>}
          {project.status === 'missing' && <span className="session-import-badge">{t('SessionImportSettings.missingFolder')}</span>}
          {setup && <span className="session-import-count">{t('WorkbenchImport.setup')}</span>}
          <span className="session-import-count">{t('SessionImportSettings.sessionCount', { count: sessions.length })}</span>
        </button>
      </div>
      <ul id={listId} className="settings-project-list" hidden={!expanded}>
        {expanded && setup && (
          <li className="settings-project session-import-row workbench-setup">
            <input type="checkbox" checked={setupSelectable(project) && chosen.has(setupKey(project))} disabled={!setupSelectable(project) || busy}
              onChange={(event) => toggle([setupKey(project)], event.target.checked)} aria-label={t('WorkbenchImport.selectSetup', { name: project.name })} />
            <div className="workbench-setup-text">
              <span>{t('WorkbenchImport.setup')}{setup.problem && <span className="session-import-badge">{t(`WorkbenchImport.setupProblem.${setup.problem}`)}</span>}</span>
              <pre className="mono">{setup.command}</pre>
              {setup.variables.length > 0 ? <p className="muted">{t('WorkbenchImport.setupVariables', { names: setup.variables.join(', ') })}</p>
                : !setup.problem && <p className="muted">{t('WorkbenchImport.setupHint')}</p>}
            </div>
          </li>
        )}
        {expanded && sessions.length > 1 && (
          <li className="settings-project session-import-row">
            <label className="workbench-all-sessions">
              <input type="checkbox" checked={all} disabled={!available.length || busy} onChange={(event) => toggle(available, event.target.checked)}
                ref={(input) => { if (input) input.indeterminate = selected > 0 && !all }} />
              {t('WorkbenchImport.allSessions')}
            </label>
          </li>
        )}
        {expanded && sessions.map((session) => (
          <SessionImportRow key={keyOf(session)} session={session} project={project.path} checked={chosen.has(keyOf(session))} busy={busy} onChange={(on) => toggle([keyOf(session)], on)} />
        ))}
      </ul>
    </section>
  )
}
