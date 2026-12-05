import { useEffect, useId, useRef, useState } from 'react'
import {
  DEFAULT_DISCUSSION_REQUIREMENTS,
  DiscussionPresetFields,
  DiscussionPresetName,
  MAX_DISCUSSION_MEMBERS,
  MAX_DISCUSSION_ROUNDS,
  MIN_DISCUSSION_MEMBERS,
  type AgentKind,
  type DiscussionFormat,
  type DiscussionPreset
} from '@antumi/protocol'
import { resolveModel, useAgentCatalog } from '../agent-models'
import { discussionPresetCopySeed } from '../configuration-copy'
import { askConfirm } from '../confirm-dialog'
import {
  dismissError,
  openDiscussionDraftPreset,
  useCore,
  useDiscussionFormatsSupported,
  useDiscussionMemberModesSupported,
  useDiscussionModelProvidersSupported,
  useDiscussionRequirementsSupported
} from '../core-store'
import { timeAgo } from '../conversation-state'
import { defaultRounds, DISCUSSION_FORMATS } from '../discussion-formats'
import { debateStances } from '../discussion-requirements'
import {
  defaultMemberName,
  deleteDiscussionPreset,
  discussionPresetDraftSettings,
  saveDiscussionPreset,
  type DiscussionMemberDraft
} from '../discussions'
import { t, tr } from '../i18n'
import { useInstalledAgents } from '../installed-agents'
import { agentLabel, reasonText } from '../labels'
import { matchesListSearch, searchNeedle } from '../list-search'
import { providerFor } from '../model-provider-choice'
import { usePreferences } from '../preferences'
import { AgentsPageHeader } from './AgentsPageHeader'
import { effortLabel } from './ChatOptionsBar'
import { ChatPicker } from './ChatPicker'
import { SupportActions } from './ContactAuthor'
import { DiscussionMemberModePicker } from './DiscussionMemberModePicker'
import { DiscussionMemberModelPicker } from './DiscussionMemberModelPicker'
import { DiscussionRequirements } from './DiscussionRequirements'
import {
  AgentIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CloseIcon,
  CopyIcon,
  GroupChatIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon
} from './icons'
import { ListSearch } from './ListSearch'
import { ProviderPicker } from './ProviderPicker'

function presetMetaText(preset: DiscussionPreset): string {
  const parts = [
    t('DiscussionPresets.metaSummary', {
      count: preset.members.length,
      format: DISCUSSION_FORMATS[preset.format].label
    })
  ]
  if (preset.format === 'review') {
    parts.push(t('DiscussionPresets.revisionsShort', { rounds: preset.maxRounds }))
  } else if (preset.format === 'roundtable') {
    parts.push(t('DiscussionPresets.roundsShort', { rounds: preset.maxRounds }))
  }
  if (preset.anonymous) {
    parts.push(t('DiscussionDraft.anonymousShort'))
  }
  return parts.join(' \u00b7 ')
}

function defaultPresetMembers(
  installed: readonly AgentKind[],
  defaultProvider: (agent: AgentKind) => string | undefined
): DiscussionMemberDraft[] {
  const first = installed[0] ?? 'claude'
  const second = installed.find((agent) => agent !== first) ?? first
  const firstProvider = defaultProvider(first)
  const secondProvider = defaultProvider(second)
  return [
    {
      key: crypto.randomUUID(),
      agent: first,
      ...(firstProvider ? { modelProvider: firstProvider } : {}),
      name: null,
      role: ''
    },
    {
      key: crypto.randomUUID(),
      agent: second,
      ...(secondProvider ? { modelProvider: secondProvider } : {}),
      name: first === second ? `${defaultMemberName(second, null)} 2` : null,
      role: ''
    }
  ]
}

function PresetMemberRow({
  member,
  index,
  count,
  agents,
  providersSupported,
  chair,
  author,
  busy,
  removable,
  onChange,
  onMoveUp,
  onMoveDown,
  onRemove,
  onChair
}: {
  member: DiscussionMemberDraft
  index: number
  count: number
  agents: readonly AgentKind[]
  providersSupported: boolean
  chair: boolean
  author: boolean
  busy: boolean
  removable: boolean
  onChange: (next: DiscussionMemberDraft) => void
  onMoveUp: () => void
  onMoveDown: () => void
  onRemove: () => void
  onChair: () => void
}) {
  const providers = useCore((state) => state.modelProviders)
  const modesSupported = useDiscussionMemberModesSupported()
  const memberAgents = agents.includes(member.agent) ? agents : [member.agent, ...agents]
  const provider = providersSupported ? providerFor(providers, member.modelProvider, member.agent) : null
  const catalog = useAgentCatalog(member.agent, true, provider, providersSupported ? member.modelProvider : undefined)
  const shownName = member.name ?? defaultMemberName(member.agent, member.model ?? null)

  return (
    <li className="discussion-draft-member discussion-preset-member" data-provider={providersSupported || undefined}>
      <span className="discussion-preset-order">
        <span className="discussion-draft-index">{String.fromCharCode(65 + index)}</span>
        <span className="discussion-preset-move">
          <button
            type="button"
            className="icon-button"
            aria-label={`${t('DiscussionPresets.moveUp')} (${shownName})`}
            data-tooltip={t('DiscussionPresets.moveUp')}
            disabled={busy || index === 0}
            onClick={onMoveUp}
          >
            <ArrowUpIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={`${t('DiscussionPresets.moveDown')} (${shownName})`}
            data-tooltip={t('DiscussionPresets.moveDown')}
            disabled={busy || index === count - 1}
            onClick={onMoveDown}
          >
            <ArrowDownIcon />
          </button>
        </span>
      </span>
      <div className="discussion-draft-config">
        <ChatPicker
          label="Agent"
          value={member.agent}
          placeholder="Agent"
          disabled={busy}
          options={memberAgents.map((agent) => ({
            value: agent,
            label: agentLabel(agent),
            icon: <AgentIcon agent={agent} />,
            ...(!agents.includes(agent) ? { description: t('AgentPicker.notInstalled') } : {})
          }))}
          onChange={(value) => {
            const agent = memberAgents.find((each) => each === value)
            if (agent) onChange({ ...member, agent, modelProvider: undefined, model: undefined, effort: undefined })
          }}
        />
        {providersSupported && (
          <span className="discussion-draft-provider">
            <ProviderPicker
              agent={member.agent}
              value={member.modelProvider ?? null}
              disabled={busy}
              onChange={(modelProvider) =>
                onChange({ ...member, modelProvider: modelProvider ?? undefined, model: undefined, effort: undefined })
              }
            />
          </span>
        )}
        <DiscussionMemberModelPicker
          member={member}
          catalog={catalog}
          provider={provider}
          providersSupported={providersSupported}
          disabled={busy}
          onChange={onChange}
        />
        {modesSupported && (
          <DiscussionMemberModePicker
            agent={member.agent}
            model={resolveModel(catalog, { model: member.model, effort: member.effort }).model}
            onProvider={Boolean(provider)}
            loading={catalog === undefined}
            value={member.permissionMode}
            disabled={busy}
            onChange={(permissionMode) => onChange({ ...member, permissionMode })}
          />
        )}
      </div>
      <div className="discussion-draft-voice">
        <label className="discussion-draft-name">
          <span aria-hidden="true">@</span>
          <input
            aria-label={t('DiscussionDraft.memberSNameUsedToMentionThem', { value1: index + 1 })}
            value={shownName}
            maxLength={60}
            disabled={busy}
            onChange={(event) => onChange({ ...member, name: event.target.value })}
            onBlur={() => {
              if (member.name !== null && !member.name.trim()) onChange({ ...member, name: null })
            }}
          />
        </label>
        <input
          className="discussion-draft-role"
          aria-label={t('DiscussionDraft.memberSPositionOrPerspective', { value1: index + 1 })}
          placeholder={t('DiscussionDraft.optionalEG', { value1: t('DiscussionDraft.critic') })}
          value={member.role}
          maxLength={2000}
          disabled={busy}
          onChange={(event) => onChange({ ...member, role: event.target.value })}
        />
      </div>
      <label
        className="discussion-draft-chair"
        data-tooltip={
          author
            ? t('DiscussionDraft.theAuthorWritesTheDraft')
            : t('DiscussionDraft.theChairSummarizesWhenTheDiscussionEnds')
        }
      >
        {tr(author ? 'DiscussionDraft.author' : 'DiscussionDraft.chair', {
          value1: <input type="radio" name="discussion-preset-chair" checked={chair} disabled={busy} onChange={onChair} />
        })}
      </label>
      <button
        type="button"
        className="icon-button"
        aria-label={t('DiscussionDraft.removeMember', { value1: index + 1 })}
        data-tooltip={t('ChatQuoteCards.remove')}
        disabled={busy || !removable}
        onClick={onRemove}
      >
        <CloseIcon />
      </button>
    </li>
  )
}

export function PresetEditor({
  preset,
  seed,
  onBusyChange,
  onCancel,
  onSaved
}: {
  preset: DiscussionPreset | null
  seed: DiscussionPresetFields | null
  onBusyChange?: (busy: boolean) => void
  onCancel: () => void
  onSaved: (saved: DiscussionPreset) => void
}) {
  const installed = useInstalledAgents()
  const formatsSupported = useDiscussionFormatsSupported()
  const providersSupported = useDiscussionModelProvidersSupported()
  const requirementsSupported = useDiscussionRequirementsSupported()
  const available: readonly DiscussionFormat[] = formatsSupported ? ['roundtable', 'review', 'research'] : ['roundtable']

  const baseline = preset ?? seed
  const initialDraft = baseline
    ? discussionPresetDraftSettings(
        {
          members: baseline.members.map((member) => ({ ...member, role: member.role ?? '' })),
          chair: baseline.chair,
          format: baseline.format ?? 'roundtable',
          maxRounds: baseline.maxRounds ?? defaultRounds(baseline.format ?? 'roundtable'),
          anonymous: baseline.anonymous ?? false,
          requirements: baseline.requirements ?? DEFAULT_DISCUSSION_REQUIREMENTS
        },
        () => crypto.randomUUID()
      )
    : null

  const defaultProvider = (agent: AgentKind) => {
    const picked = usePreferences.getState().defaultProviders[agent]
    return providersSupported && picked ? picked : undefined
  }

  const [name, setName] = useState(baseline?.name ?? '')
  const [description, setDescription] = useState(baseline?.description ?? '')
  const [members, setMembers] = useState<DiscussionMemberDraft[]>(
    () => initialDraft?.members ?? defaultPresetMembers(installed, defaultProvider)
  )
  const [chair, setChair] = useState(initialDraft?.chair ?? 0)
  const [format, setFormat] = useState<DiscussionFormat>(baseline?.format ?? 'roundtable')
  const [maxRounds, setMaxRounds] = useState(baseline?.maxRounds ?? defaultRounds(baseline?.format ?? 'roundtable'))
  const [anonymous, setAnonymous] = useState(baseline?.anonymous ?? false)
  const [requirements, setRequirements] = useState(baseline?.requirements ?? DEFAULT_DISCUSSION_REQUIREMENTS)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [serverError, setServerError] = useState(false)

  const form = useRef<HTMLFormElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const saving = useRef(false)
  const nameId = useId()
  const descId = useId()

  useEffect(() => () => onBusyChange?.(false), [onBusyChange])

  const reviewing = format === 'review'
  const researching = format === 'research'
  const names = members.map((member) => (member.name ?? defaultMemberName(member.agent, member.model ?? null)).trim())

  const updateMember = (index: number, next: DiscussionMemberDraft) => {
    setMembers((current) => current.map((each, at) => (at === index ? next : each)))
    setError(null)
    setServerError(false)
  }

  const moveMember = (from: number, to: number) => {
    if (to < 0 || to >= members.length || from === to) return
    const next = [...members]
    const [moved] = next.splice(from, 1)
    if (!moved) return
    next.splice(to, 0, moved)
    setMembers(next)
    setChair((current) => {
      if (current === from) return to
      if (from < to && current > from && current <= to) return current - 1
      if (to < from && current >= to && current < from) return current + 1
      return current
    })
    setError(null)
  }

  const removeMember = (index: number) => {
    if (members.length <= MIN_DISCUSSION_MEMBERS) return
    setMembers(members.filter((_, at) => at !== index))
    setChair((current) => (current === index ? 0 : current > index ? current - 1 : current))
    setError(null)
  }

  const addMember = () => {
    if (members.length >= MAX_DISCUSSION_MEMBERS) return
    const agent = installed[members.length % Math.max(installed.length, 1)] ?? 'claude'
    const modelProvider = defaultProvider(agent)
    const candidate = defaultMemberName(agent, null)
    const used = new Set(names)
    let uniqueName: string | null = null
    if (used.has(candidate)) {
      let n = 2
      while (used.has(`${candidate} ${n}`)) n++
      uniqueName = `${candidate} ${n}`
    }
    setMembers([
      ...members,
      {
        key: crypto.randomUUID(),
        agent,
        ...(modelProvider ? { modelProvider } : {}),
        name: uniqueName,
        role: ''
      }
    ])
    setError(null)
  }

  const pickRequirementPreset = (pickedId: string) => {
    if (pickedId !== 'debate') return
    const stances = debateStances(members.length)
    setMembers(members.map((member, index) => ({ ...member, role: stances.roles[index] ?? '' })))
    setChair(stances.chair)
  }

  const save = async () => {
    if (saving.current) return
    const parsedName = DiscussionPresetName.safeParse(name)
    if (!parsedName.success) {
      setServerError(false)
      setError(t('DiscussionPresets.nameRequired'))
      nameInput.current?.focus()
      return
    }
    const parsed = DiscussionPresetFields.safeParse({
      name: parsedName.data,
      description: description.trim(),
      members: members.map((member, index) => ({
        agent: member.agent,
        ...(providersSupported && member.modelProvider ? { modelProvider: member.modelProvider } : {}),
        ...(member.model ? { model: member.model } : {}),
        ...(member.effort ? { effort: member.effort } : {}),
        ...(member.permissionMode ? { permissionMode: member.permissionMode } : {}),
        name: names[index] ?? defaultMemberName(member.agent, member.model ?? null),
        role: member.role.trim()
      })),
      chair,
      format,
      maxRounds,
      anonymous,
      requirements: requirements.trim()
    })
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const reason: unknown = issue?.code === 'custom' ? issue.params?.reason : undefined
      setServerError(false)
      setError(typeof reason === 'string' ? reasonText(reason, issue?.message ?? '') : issue?.message ?? t('DiscussionPresets.checkConfig'))
      return
    }
    saving.current = true
    setBusy(true)
    onBusyChange?.(true)
    setError(null)
    setServerError(false)
    const saved = await saveDiscussionPreset(parsed.data, preset?.id)
    saving.current = false
    if (!form.current) return
    setBusy(false)
    onBusyChange?.(false)
    if (!saved) {
      const failure = useCore.getState().error
      dismissError()
      setServerError(true)
      setError(failure ?? t('DiscussionPresets.checkConfig'))
      return
    }
    onSaved(saved)
  }

  return (
    <form
      ref={form}
      className="squad-page-body squad-editor-form"
      onInvalidCapture={(event) => {
        event.preventDefault()
        setServerError(false)
        setError(t('DiscussionPresets.nameRequired'))
        nameInput.current?.focus()
      }}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <p className="squad-block-hint muted">{t('DiscussionPresets.savedNote')}</p>
      <fieldset className="squad-fields" disabled={busy}>
        <label className="squad-field" htmlFor={nameId}>
          <span><b>{t('DiscussionPresets.nameLabel')}</b></span>
          <input
            ref={nameInput}
            id={nameId}
            className="input"
            autoFocus={!preset}
            value={name}
            maxLength={200}
            required
            placeholder={t('DiscussionPresets.namePlaceholder')}
            onChange={(event) => { setName(event.target.value); setError(null); setServerError(false) }}
          />
        </label>
        <label className="squad-field" htmlFor={descId}>
          <span>
            <b>{t('DiscussionPresets.descriptionLabel')}</b> <span className="muted">{t('Squads.optional')}</span>
          </span>
          <input
            id={descId}
            className="input"
            value={description}
            maxLength={2000}
            placeholder={t('DiscussionPresets.descriptionPlaceholder')}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
      </fieldset>

      <section className="squad-block" aria-label={t('DiscussionPresets.membersSection')}>
        <h3>{t('DiscussionPresets.membersSection')} <span className="muted">{members.length}</span></h3>
        <p className="muted squad-block-hint">{t('DiscussionPresets.membersHint')}</p>
        <ul className="discussion-draft-members discussion-preset-members" aria-label={t('DiscussionDraft.members')}>
          {members.map((member, index) => (
            <PresetMemberRow
              key={member.key}
              member={member}
              index={index}
              count={members.length}
              agents={installed}
              providersSupported={providersSupported}
              chair={chair === index}
              author={reviewing}
              busy={busy}
              removable={members.length > MIN_DISCUSSION_MEMBERS}
              onChange={(next) => updateMember(index, next)}
              onMoveUp={() => moveMember(index, index - 1)}
              onMoveDown={() => moveMember(index, index + 1)}
              onRemove={() => removeMember(index)}
              onChair={() => setChair(index)}
            />
          ))}
        </ul>
        {members.length < MAX_DISCUSSION_MEMBERS && (
          <button type="button" className="link-button discussion-draft-add" disabled={busy} onClick={addMember}>
            {t('DiscussionDraft.addMember')}
          </button>
        )}
      </section>

      <section className="squad-block" aria-label={t('DiscussionPresets.formatSection')}>
        <h3>{t('DiscussionPresets.formatSection')}</h3>
        <div className="discussion-preset-format-row">
          {formatsSupported && (
            <label className="discussion-preset-inline-field">
              <span>{t('discussionFormats.label')}</span>
              <ChatPicker
                label={t('discussionFormats.label')}
                value={format}
                placeholder={DISCUSSION_FORMATS[format].label}
                placement="below"
                disabled={busy}
                options={available.map((each) => ({
                  value: each,
                  label: DISCUSSION_FORMATS[each].label,
                  description: DISCUSSION_FORMATS[each].description
                }))}
                onChange={(value) => {
                  const next = available.find((each) => each === value)
                  if (!next || next === format) return
                  setFormat(next)
                  setMaxRounds(defaultRounds(next))
                }}
              />
            </label>
          )}
          {!researching && (
            <span className="discussion-draft-rounds">
              {tr(reviewing ? 'DiscussionDraft.upToRevisions' : 'DiscussionDraft.upToSummarizeEarlyWhenPositionsRemainUnchanged', {
                value1: (
                  <ChatPicker
                    label={t('DiscussionDraft.maximumRounds')}
                    value={String(maxRounds)}
                    placeholder={t('DiscussionDraft.rounds', { rounds: maxRounds })}
                    placement="below"
                    disabled={busy}
                    options={Array.from({ length: MAX_DISCUSSION_ROUNDS }, (_, index) => ({
                      value: String(index + 1),
                      label: reviewing
                        ? t('DiscussionDraft.revisions', { value1: index + 1 })
                        : t('DiscussionDraft.rounds_823', { value1: index + 1 })
                    }))}
                    onChange={(value) => setMaxRounds(Number(value))}
                  />
                )
              })}
            </span>
          )}
          <label className="discussion-preset-anonymous" data-tooltip={t('DiscussionDraft.useMemberABWithoutRevealingAgentOr')}>
            {tr('DiscussionDraft.anonymousPeerReview', {
              value1: (
                <input
                  type="checkbox"
                  checked={anonymous}
                  disabled={busy}
                  onChange={(event) => setAnonymous(event.target.checked)}
                />
              )
            })}
          </label>
        </div>
        {requirementsSupported && (
          <DiscussionRequirements
            value={requirements}
            onChange={setRequirements}
            disabled={busy}
            roundtable={format === 'roundtable'}
            onPreset={pickRequirementPreset}
          />
        )}
      </section>

      {error && (
        <p className="modal-error" role="alert">
          {error}
          {serverError && <SupportActions error={error} />}
        </p>
      )}
      <footer className="squad-editor-footer">
        <button type="button" className="button ghost" disabled={busy} onClick={onCancel}>
          {t('ChatCommandSettings.cancel')}
        </button>
        <button className="button primary" type="submit" disabled={busy}>
          {busy ? t('SourceSettingsSection.saving') : t('FileEditor.save')}
        </button>
      </footer>
    </form>
  )
}

export function presetEditorHeaderBack(
  editing: boolean,
  editorBusy: boolean,
  onBack: () => void
): { label: string; disabled: boolean; onClick: () => void } | undefined {
  return editing ? { label: t('DiscussionPresets.back'), disabled: editorBusy, onClick: onBack } : undefined
}

export function DiscussionPresetsView({ editorBusy, onBusyChange }: { editorBusy: boolean; onBusyChange: (busy: boolean) => void }) {
  const presets = useCore((state) => state.discussionPresets)
  const [view, setView] = useState<'list' | 'editor'>('list')
  const [editingPreset, setEditingPreset] = useState<DiscussionPreset | null>(null)
  const [seed, setSeed] = useState<DiscussionPresetFields | null>(null)
  const [copyFrom, setCopyFrom] = useState<string | null>(null)
  const [editorKey, setEditorKey] = useState(() => crypto.randomUUID())
  const [query, setQuery] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const sorted = [...presets].sort((a, b) => b.updatedAt - a.updatedAt)
  const shown = sorted.filter((preset) => matchesListSearch(preset, query))
  const searching = searchNeedle(query) !== ''
  const now = Date.now()

  const create = () => {
    setEditingPreset(null)
    setSeed(null)
    setCopyFrom(null)
    setEditorKey(crypto.randomUUID())
    setView('editor')
  }

  const edit = (preset: DiscussionPreset) => {
    setEditingPreset(preset)
    setSeed(null)
    setCopyFrom(null)
    setEditorKey(crypto.randomUUID())
    setView('editor')
  }

  const copy = (source: DiscussionPreset) => {
    setEditingPreset(null)
    setSeed(discussionPresetCopySeed(source, sorted))
    setCopyFrom(source.id)
    setEditorKey(crypto.randomUUID())
    setView('editor')
  }

  const leave = (force = false) => {
    if (!force && editorBusy) return
    setView('list')
    setEditingPreset(null)
    setSeed(null)
    setCopyFrom(null)
  }

  const remove = async (preset: DiscussionPreset) => {
    if (!await askConfirm({
      message: t('DiscussionPresets.deleteConfirm', { name: preset.name }),
      confirm: t('ChatCommandSettings.delete'),
      danger: true
    })) return
    setBusyId(preset.id)
    await deleteDiscussionPreset(preset.id)
    setBusyId((current) => (current === preset.id ? null : current))
  }

  const editing = view === 'editor'
  const headerTitle = editing
    ? editingPreset
      ? t('DiscussionPresets.editTitle', { name: editingPreset.name })
      : copyFrom
        ? t('DiscussionPresets.copyTitle')
        : t('DiscussionPresets.newTitle')
    : t('DiscussionPresets.title')

  return (
    <section
      className="worktrees-page agents-page discussion-presets-page"
      data-editing={editing || undefined}
      aria-label={t('DiscussionPresets.title')}
    >
      <AgentsPageHeader
        title={headerTitle}
        description={editing ? null : t('DiscussionPresets.description')}
        back={presetEditorHeaderBack(editing, editorBusy, () => leave())}
        closeDisabled={editorBusy}
        actions={
          !editing && (
            <button type="button" className="button primary" onClick={create}>
              <PlusIcon />
              {t('DiscussionPresets.create')}
            </button>
          )
        }
      />
      {editing ? (
        <PresetEditor
          key={editorKey}
          preset={editingPreset}
          seed={seed}
          onBusyChange={onBusyChange}
          onCancel={() => leave()}
          onSaved={() => leave(true)}
        />
      ) : (
        <section className="discussion-presets-section" aria-label={t('DiscussionPresets.title')}>
          <ListSearch
            label={t('DiscussionPresets.search')}
            hint={t('ListSearch.byNameOrDescription')}
            value={query}
            onChange={setQuery}
          />
          {searching && shown.length === 0 ? (
            <p className="worktrees-empty muted">{t('DiscussionPresets.noSearchMatches', { query: query.trim() })}</p>
          ) : (
            <>
              {!searching && shown.length === 0 && (
                <p className="agent-templates-empty muted">{t('DiscussionPresets.empty')}</p>
              )}
              <ul className="squad-cards discussion-preset-list">
                {shown.map((preset) => (
                  <li key={preset.id}>
                    <article className="squad-card agent-profile-card discussion-preset-card">
                      <button type="button" className="agent-profile-card-main" onClick={() => edit(preset)}>
                        <span className="squad-card-top">
                          <span className="squad-card-icon" aria-hidden="true"><GroupChatIcon /></span>
                          <span className="squad-card-name">{preset.name}</span>
                        </span>
                        <span className="squad-card-description" data-empty={!preset.description || undefined}>
                          {preset.description || t('Squads.noDescription')}
                        </span>
                        <span className="squad-card-members">
                          {preset.members.map((member, index) => (
                            <span
                              key={`${index}:${member.name}`}
                              className="squad-card-member"
                              data-lead={index === preset.chair || undefined}
                              title={[
                                member.name,
                                member.model ?? t('ChatPicker.defaultModel'),
                                member.effort ? effortLabel(member.effort) : null,
                                member.role
                              ].filter(Boolean).join(' · ')}
                            >
                              <AgentIcon agent={member.agent} />
                              {member.name}
                            </span>
                          ))}
                        </span>
                        <span className="squad-card-foot">
                          <span>{presetMetaText(preset)}</span>
                          <span className="squad-card-time">
                            {t('SourceInboxView.updated', { value1: timeAgo(preset.updatedAt, now) })}
                          </span>
                        </span>
                      </button>
                      <footer className="agent-profile-card-actions">
                        <button
                          type="button"
                          className="button"
                          onClick={() => openDiscussionDraftPreset(preset)}
                        >
                          {t('DiscussionPresets.start')}
                        </button>
                        <button
                          type="button"
                          className="tool-button"
                          aria-label={t('DiscussionPresets.edit')}
                          data-tooltip={t('DiscussionPresets.edit')}
                          onClick={() => edit(preset)}
                        >
                          <PencilIcon />
                        </button>
                        <button
                          type="button"
                          className="tool-button"
                          aria-label={t('CopyButton.copy')}
                          data-tooltip={t('CopyButton.copy')}
                          onClick={() => copy(preset)}
                        >
                          <CopyIcon />
                        </button>
                        <button
                          type="button"
                          className="tool-button"
                          aria-label={t('DiscussionPresets.delete')}
                          data-tooltip={t('DiscussionPresets.delete')}
                          disabled={busyId === preset.id}
                          onClick={() => void remove(preset)}
                        >
                          <TrashIcon />
                        </button>
                      </footer>
                    </article>
                  </li>
                ))}
                {!searching && (
                  <li>
                    <button type="button" className="squad-card squad-card-new" onClick={create}>
                      <span className="squad-card-plus"><PlusIcon /></span>
                      {t('DiscussionPresets.create')}
                      <span className="squad-card-new-hint">{t('DiscussionPresets.createHint')}</span>
                    </button>
                  </li>
                )}
              </ul>
            </>
          )}
        </section>
      )}
    </section>
  )
}
