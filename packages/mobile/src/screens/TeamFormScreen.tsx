import { useEffect, useMemo, useRef, useState } from 'react'
import { StyleSheet, Text, TextInput, View } from 'react-native'
import { usePreventRemove } from '@react-navigation/native'
import { Check, Cpu, Crown, Link2, Plus, ShieldCheck, SlidersHorizontal, Trash2, Users, Brain } from 'lucide-react-native'
import { randomUUID } from 'expo-crypto'
import { agentMode, agentSupportsReadOnly, MAX_SQUAD_MEMBERS, SquadFields, squadTeamModes, type AgentKind, type AgentProfile, type SquadMember } from '@antumi/protocol'
import { AgentPicker, ProviderChoice, useReadyAgents, useStartOptions } from '../components/pickers'
import { ChoiceList, Sheet } from '../components/sheet'
import { AgentAvatar, Button, Card, EmptyState, ListGroup, ListRow, Muted, Screen, confirmTap } from '../components/ui'
import { t } from '../i18n'
import { agentName, effortName, modeDescription, modeName } from '../labels'
import { pop } from '../navigation'
import { canOperate, saveSquad, teamsSupported, useSession } from '../session'
import {
  defaultAddedMember, defaultSquadMembers, leadMember, linkedProfileIssue, linkableProfiles, memberWithProfile, memberWithoutProfile,
  membersWithLeader, resolvedMember, squadMemberFields, teamMemberForSave, type LinkedProfileIssue, type TeamMemberLabels
} from '../team-edit'
import { space, type, useTheme } from '../theme'

const memberLabels = (): TeamMemberLabels => ({
  leader: t('teamLeader'),
  leaderRole: t('teamLeaderRole'),
  developer: t('agentDevelop'),
  developerRole: t('teamDeveloperRole'),
  reviewer: t('teamReviewer'),
  reviewerRole: t('teamReviewerRole')
})

const EMPTY_PROVIDER_DEFAULTS: Record<string, string | null> = {}

function memberName(member: SquadMember, leader: boolean): string {
  return leader ? `${member.name} · ${t('teamLeader')}` : member.name
}

function memberSubtitle(member: SquadMember, leader: boolean): string {
  return [leader ? t('teamLeader') : member.capability === 'develop' ? t('agentDevelop') : t('agentReadOnly'), agentName(member.agent), member.role].filter(Boolean).join(' · ')
}

function validationError(error: { issues: { code: string; message: string; params?: Record<string, unknown> }[] }): string {
  const issue = error.issues[0]
  const reason = issue?.code === 'custom' ? issue.params?.reason : undefined
  if (reason === 'squad-leader-read-only') return t('teamLeaderReadOnly')
  if (reason === 'squad-developer-required') return t('teamDeveloperRequired')
  if (reason === 'squad-member-duplicate') return t('teamMemberDuplicate')
  return issue?.message || t('teamCheckConfiguration')
}

function profileIssueText(issue: LinkedProfileIssue, name: string): string {
  if (issue === 'missing') return t('teamProfileMissing', { name })
  if (issue === 'archived') return t('teamProfileArchived', { name })
  if (issue === 'channels') return t('teamProfileChannels', { name })
  if (issue === 'coordinator') return t('teamProfileCoordinator', { name })
  return t('teamProfileCapability', { name })
}

export function TeamFormScreen({ id }: { id?: string }) {
  const theme = useTheme()
  const squads = useSession((state) => state.squads)
  const profiles = useSession((state) => state.agents) ?? []
  const online = useSession((state) => state.status === 'online')
  const supported = useSession(teamsSupported)
  const defaultProviders = useSession((state) => state.settings.defaultProviders?.[state.current ?? ''] ?? EMPTY_PROVIDER_DEFAULTS)
  const squad = id ? squads?.find((each) => each.id === id) ?? null : null
  const ready = useReadyAgents()
  const labels = useMemo(memberLabels, [])
  const initialized = useRef(false)
  const [loaded, setLoaded] = useState(!id)
  const [name, setName] = useState(squad?.name ?? '')
  const [description, setDescription] = useState(squad?.description ?? '')
  const [instructions, setInstructions] = useState(squad?.instructions ?? '')
  const [members, setMembers] = useState<SquadMember[]>(squad?.members ?? [])
  const [leaderId, setLeaderId] = useState(squad?.leaderId ?? '')
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // A team that arrives after the page opened fills the blank form once.
  useEffect(() => {
    if (loaded || !squad) return
    setName(squad.name)
    setDescription(squad.description)
    setInstructions(squad.instructions)
    setMembers(squad.members)
    setLeaderId(squad.leaderId)
    setLoaded(true)
  }, [loaded, squad])

  // A new team starts with a lead, a developer and a reviewer from the agents ready on this
  // computer. It waits for the list rather than guessing an engine that will not start.
  useEffect(() => {
    if (id || initialized.current || !ready.agents?.length) return
    initialized.current = true
    const initial = defaultSquadMembers(ready.agents, labels, randomUUID, (agent) => defaultProviders[agent] ?? null)
    setMembers(initial)
    setLeaderId(initial[0]!.id)
  }, [defaultProviders, id, labels, ready.agents])

  const member = editingMemberId ? members.find((each) => each.id === editingMemberId) : null
  const profileMap = useMemo(() => Object.fromEntries(profiles.map((profile) => [profile.id, profile])), [profiles])
  const leader = members.find((each) => each.id === leaderId) ?? null
  const otherMembers = members.filter((each) => each.id !== leaderId)
  const supportedOnPhone = supported && canOperate()
  const canSave = supportedOnPhone && online && name.trim() !== '' && members.length >= 2 && Boolean(leader)

  const updateMember = (next: SquadMember) => {
    setMembers((current) => current.map((each) => each.id === next.id ? next : each))
    setError(null)
  }
  const add = () => {
    if (!ready.agents?.length || members.length >= MAX_SQUAD_MEMBERS) return
    const next = defaultAddedMember(ready.agents, t('teamMemberName', { number: members.length + 1 }), randomUUID, (agent) => defaultProviders[agent] ?? null)
    setMembers((current) => [...current, next])
    setEditingMemberId(next.id)
  }
  const makeLeader = (next: SquadMember) => {
    setLeaderId(next.id)
    setMembers((current) => membersWithLeader(current, next))
    setEditingMemberId(null)
    setError(null)
  }
  const removeMember = (id: string) => {
    if (members.length <= 2 || id === leaderId) return
    setMembers((current) => current.filter((each) => each.id !== id))
    setEditingMemberId(null)
    setError(null)
  }
  const save = async () => {
    if (!canSave || busy) return
    confirmTap()
    const broken = members
      .map((each) => ({ member: each, issue: linkedProfileIssue(each, profileMap) }))
      .find((each) => each.issue)
    if (broken) {
      setEditingMemberId(broken.member.id)
      return
    }
    const parsed = SquadFields.safeParse({ name, description, instructions, leaderId, members: members.map(squadMemberFields) })
    if (!parsed.success) {
      setError(validationError(parsed.error))
      return
    }
    setBusy(true)
    const saved = await saveSquad(parsed.data, id)
    setBusy(false)
    if (saved) pop()
  }

  if (id && squads === null) return <Screen title={t('editTeam')} onBack={() => pop()}><Muted>{t('teamLoading')}</Muted></Screen>
  if (id && !squad) return <Screen title={t('editTeam')} onBack={() => pop()}><EmptyState icon={Users} title={t('noTeams')} /></Screen>
  if (!supported) return <Screen title={id ? t('editTeam') : t('newTeam')} onBack={() => pop()}><Muted>{t('teamManagementUnsupported')}</Muted></Screen>
  if (!canOperate()) return <Screen title={id ? t('editTeam') : t('newTeam')} onBack={() => pop()}><Muted>{t('teamManagementNeedsOperate')}</Muted></Screen>
  if (!id && ready.agents === null) return <Screen title={t('newTeam')} onBack={() => pop()}>
    {ready.agentsFailed ? <EmptyState icon={Users} title={t('teamNoReadyAgents')} action={<Button label={t('retry')} onPress={ready.retryAgents} />} /> : <Muted>{t('loadingAgents')}</Muted>}
  </Screen>
  if (!id && ready.agents?.length === 0) return <Screen title={t('newTeam')} onBack={() => pop()}><EmptyState icon={Users} title={t('teamNoReadyAgents')} /></Screen>
  if (member) return (
    <TeamMemberEditor
      key={member.id}
      member={member}
      leader={member.id === leaderId}
      profiles={profiles}
      installed={ready.agents ?? []}
      canRemove={members.length > 2 && member.id !== leaderId}
      onSave={(next) => { updateMember(next); setEditingMemberId(null) }}
      onMakeLeader={makeLeader}
      onRemove={() => removeMember(member.id)}
      onCancel={() => setEditingMemberId(null)}
    />
  )
  return (
    <Screen title={id ? t('editTeam') : t('newTeam')} subtitle={squad?.archivedAt !== null && squad ? t('teamArchived') : undefined} onBack={() => pop()}>
      <Card>
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('teamName')}</Text>
          <TextInput accessibilityLabel={t('teamName')} style={[type.rowTitle, styles.input, { color: theme.text }]}
            placeholder={t('teamNamePlaceholder')} placeholderTextColor={theme.text3} value={name} onChangeText={(value) => { setName(value); setError(null) }}
            maxLength={200} autoFocus={!id} returnKeyType="next" />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('teamDescription')}</Text>
          <TextInput accessibilityLabel={t('teamDescription')} style={[type.body, styles.input, { color: theme.text }]}
            placeholder={t('teamDescriptionPlaceholder')} placeholderTextColor={theme.text3} value={description} onChangeText={setDescription} maxLength={2000} multiline />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('teamInstructions')}</Text>
          <TextInput accessibilityLabel={t('teamInstructions')} style={[type.body, styles.instructions, { color: theme.text }]}
            placeholder={t('teamInstructionsPlaceholder')} placeholderTextColor={theme.text3} value={instructions} onChangeText={setInstructions}
            maxLength={10000} multiline textAlignVertical="top" />
        </View>
      </Card>
      {leader ? <ListGroup title={t('teamLeader')}>
        <ListRow leading={<AgentAvatar agent={resolvedMember(leader, profileMap).agent} />} title={memberName(leader, true)} subtitle={memberSubtitle(resolvedMember(leader, profileMap), true)}
          subtitleLines={2} onPress={() => setEditingMemberId(leader.id)} />
      </ListGroup> : null}
      <ListGroup title={`${t('teamMembers')} · ${otherMembers.length}`}>
        {otherMembers.map((each) => {
          const resolved = resolvedMember(each, profileMap)
          return <ListRow key={each.id} leading={<AgentAvatar agent={resolved.agent} />} title={each.name} subtitle={memberSubtitle(resolved, false)} subtitleLines={2}
            onPress={() => setEditingMemberId(each.id)} />
        })}
        {members.length < MAX_SQUAD_MEMBERS
          ? <ListRow leading={<Plus size={20} color={theme.accent} strokeWidth={2} />} title={t('teamAddMember')} onPress={add} />
          : <ListRow leading={<Users size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('teamMaxMembers', { count: MAX_SQUAD_MEMBERS })} chevron={false} />}
      </ListGroup>
      {error ? <Text style={[type.secondary, { color: theme.danger }]}>{error}</Text> : null}
      <Button label={id ? t('teamSave') : t('teamCreate')} kind="primary" icon={Check} wide busy={busy} disabled={!canSave} onPress={() => void save()} />
    </Screen>
  )
}

function TeamMemberEditor({ member, leader, profiles, installed, canRemove, onSave, onMakeLeader, onRemove, onCancel }: {
  member: SquadMember
  leader: boolean
  profiles: readonly AgentProfile[]
  installed: readonly AgentKind[]
  canRemove: boolean
  onSave: (member: SquadMember) => void
  onMakeLeader: (member: SquadMember) => void
  onRemove: () => void
  onCancel: () => void
}) {
  const theme = useTheme()
  const byInstruction = useSession((state) => state.welcome?.features.includes('read-only-by-instruction') ?? false)
  const profileMap = useMemo(() => Object.fromEntries(profiles.map((profile) => [profile.id, profile])), [profiles])
  const [draft, setDraft] = useState<SquadMember>(member)
  const [picking, setPicking] = useState<'profile' | 'capability' | 'mode' | 'model' | 'effort' | null>(null)
  // The member editor lives inside the team route. A system back gesture must return to the form,
  // not throw away the whole team draft.
  usePreventRemove(true, onCancel)
  const resolved = resolvedMember(draft, profileMap)
  const profile = draft.profileId ? profileMap[draft.profileId] : null
  const options = useStartOptions(draft.agent, { modelProvider: draft.modelProvider, model: draft.model, effort: draft.effort }, false)
  const readOnlyIssue = (leader || draft.capability === 'readOnly') && !byInstruction && !agentSupportsReadOnly(resolved.agent)
  const referenceIssue = linkedProfileIssue(draft, profileMap)
  const offered = installed.length === 0 ? [resolved.agent] : installed.includes(resolved.agent) ? installed : [resolved.agent, ...installed]
  const available = leader && !byInstruction ? offered.filter(agentSupportsReadOnly) : offered
  const modeOptions = (options?.modes ?? []).filter((mode) => squadTeamModes(true).includes(mode))
  const heldMode = profile && agentMode(profile)
  const modeSupported = !draft.permissionMode || modeOptions.includes(draft.permissionMode)
  const canSave = draft.name.trim() !== '' && !readOnlyIssue && !referenceIssue
    && (Boolean(profile) || (options !== null && !options.loading))
    && (leader || draft.capability !== 'develop' || Boolean(heldMode) || modeSupported)
  const location = draft.profileId ? profile?.name ?? t('teamCustomMember') : t('teamCustomMember')
  const setAgent = (agent: AgentKind) => setDraft((current) => ({ ...current, agent, modelProvider: null, model: null, effort: null, permissionMode: null }))
  // What this seat saves: a linked agent keeps its own runtime fields; a custom one takes what the
  // catalog settled on, not a stale model that the chosen agent no longer offers.
  const memberForSave = (): SquadMember => {
    const base = { ...draft, ...resolved }
    if (profile || !options) return teamMemberForSave(base, null)
    const model = options.models.length === 0 ? draft.model : options.model?.id ?? null
    const effort = options.efforts.length === 0 ? draft.effort : options.effort ?? null
    return teamMemberForSave(base, { model, effort, modelProvider: options.modelProvider ?? null })
  }
  return (
    <Screen title={draft.name.trim() || t('teamMember')} subtitle={leader ? t('teamLeader') : draft.capability === 'develop' ? t('agentDevelop') : t('agentReadOnly')} onBack={onCancel}>
      <Card>
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('teamMemberProfile')}</Text>
          <ListRow leading={<Link2 size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('teamMemberProfile')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{location}</Text>}
            onPress={() => setPicking('profile')} />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('teamMemberNameLabel')}</Text>
          <TextInput accessibilityLabel={t('teamMemberNameLabel')} style={[type.rowTitle, styles.input, { color: theme.text }]}
            value={draft.name} onChangeText={(name) => setDraft((current) => ({ ...current, name }))} maxLength={60} autoFocus={!member.name} returnKeyType="next" />
        </View>
      </Card>
      {!profile ? <AgentPicker title={t('teamEngine')} agents={available} agent={draft.agent} onPick={setAgent} /> : (
        <ListGroup title={t('teamEngine')}>
          <ListRow leading={<AgentAvatar agent={resolved.agent} />} title={agentName(resolved.agent)} subtitle={t('teamMemberProfile')} chevron={false} />
        </ListGroup>
      )}
      <ListGroup title={t('teamConfiguration')}>
        {!leader ? <ListRow leading={<SlidersHorizontal size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('teamCapability')}
          subtitle={draft.capability === 'develop' ? t('agentDevelopHint') : t('agentReadOnlyHint')} subtitleLines={2}
          trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{draft.capability === 'develop' ? t('agentDevelop') : t('agentReadOnly')}</Text>}
          onPress={!profile || profile.capability === 'develop' ? () => setPicking('capability') : undefined} /> : null}
        {!leader && draft.capability === 'develop' ? <ListRow leading={<ShieldCheck size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('teamPermission')}
          subtitle={heldMode ? t('teamPermissionFollow') : draft.permissionMode ? modeDescription(draft.agent, draft.permissionMode) ?? t('teamPermissionFollowHint') : t('teamPermissionFollowHint')}
          subtitleLines={2} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{heldMode ? modeName(draft.agent, heldMode) : draft.permissionMode ? modeName(draft.agent, draft.permissionMode) : t('teamPermissionFollow')}</Text>}
          onPress={heldMode ? undefined : () => setPicking('mode')} /> : null}
      </ListGroup>
      {profile ? (
        <ListGroup title={t('options')}>
          {profile.modelProvider ? <ListRow title={t('provider')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{profile.modelProvider}</Text>} chevron={false} /> : null}
          <ListRow leading={<Cpu size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('model')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{profile.model ?? t('agentDefault')}</Text>} chevron={false} />
          {profile.effort ? <ListRow leading={<Brain size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('effort')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{effortName(profile.effort)}</Text>} chevron={false} /> : null}
        </ListGroup>
      ) : options ? (
        <>
          <ProviderChoice agent={draft.agent} value={options.modelProvider} onChange={(value) => { options.pickProvider(value); setDraft((current) => ({ ...current, modelProvider: value, model: null, effort: null, permissionMode: null })) }} />
          <ListGroup title={t('options')}>
            {options.loading || options.models.length > 0 ? <ListRow leading={<Cpu size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('model')}
              trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{options.model?.label ?? '…'}</Text>}
              onPress={options.models.length > 0 ? () => setPicking('model') : undefined} /> : null}
            {options.efforts.length > 0 ? <ListRow leading={<Brain size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('effort')}
              trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{draft.effort ? effortName(draft.effort) : t('agentDefault')}</Text>}
              onPress={() => setPicking('effort')} /> : null}
          </ListGroup>
        </>
      ) : (
        <Muted>{t('teamLoading')}</Muted>
      )}
      <Card>
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('teamMemberRole')}</Text>
          <TextInput accessibilityLabel={t('teamMemberRole')} style={[type.body, styles.role, { color: theme.text }]}
            placeholder={t('teamMemberRolePlaceholder')} placeholderTextColor={theme.text3} value={draft.role}
            onChangeText={(role) => setDraft((current) => ({ ...current, role }))} maxLength={2000} multiline textAlignVertical="top" />
        </View>
      </Card>
      {readOnlyIssue ? <Text style={[type.secondary, { color: theme.danger }]}>{t('teamReadOnlyUnsupported', { name: draft.name || t('teamMember'), agent: agentName(resolved.agent) })}</Text> : null}
      {referenceIssue ? <Text style={[type.secondary, { color: theme.danger }]}>{profileIssueText(referenceIssue, profile?.name ?? draft.profileId ?? '')}</Text> : null}
      {!leader && draft.capability === 'develop' && !heldMode && !modeSupported ? <Text style={[type.secondary, { color: theme.danger }]}>{t('teamPermissionUnsupported', { agent: agentName(resolved.agent) })}</Text> : null}
      <Button label={t('teamMemberSave')} kind="primary" icon={Check} wide disabled={!canSave} onPress={() => onSave(memberForSave())} />
      {!leader ? <Button label={t('teamMakeLeader')} icon={Crown} wide disabled={!canSave} onPress={() => onMakeLeader(leadMember(memberForSave()))} /> : null}
      {canRemove ? <Button label={t('teamRemoveMember')} icon={Trash2} kind="danger" wide onPress={onRemove} /> : null}
      {picking === 'profile' ? (
        <Sheet title={t('teamMemberProfile')} onClose={() => setPicking(null)}>
          {profile ? <Button label={t('teamUnlinkProfile')} onPress={() => { setDraft((current) => ({ ...memberWithoutProfile(current, resolved), permissionMode: null })); setPicking(null) }} /> : null}
          <ChoiceList
            choices={[{ value: '', label: t('teamCustomMember') }, ...linkableProfiles(profiles, leader).map((each) => ({ value: each.id, label: each.name, detail: agentName(each.agent) }))]}
            current={draft.profileId ?? ''}
            onPick={(id) => {
              if (!id) setDraft((current) => ({ ...memberWithoutProfile(current, resolved), permissionMode: null }))
              else {
                const picked = profileMap[id]
                if (picked) setDraft((current) => ({ ...memberWithProfile(current, picked, leader), permissionMode: null }))
              }
              setPicking(null)
            }}
          />
          <Muted>{profile ? t('teamMemberProfileHint') : t('teamMemberProfilePick')}</Muted>
        </Sheet>
      ) : null}
      {picking === 'capability' ? (
        <Sheet title={t('teamCapability')} onClose={() => setPicking(null)}>
          <ChoiceList
            choices={[
              { value: 'readOnly', label: t('agentReadOnly'), detail: t('agentReadOnlyHint') },
              { value: 'develop', label: t('agentDevelop'), detail: t('agentDevelopHint') }
            ]}
            current={draft.capability}
            onPick={(capability) => {
              setDraft((current) => ({ ...current, capability: capability === 'develop' ? 'develop' : 'readOnly', ...(capability === 'develop' ? {} : { permissionMode: null }) }))
              setPicking(null)
            }}
          />
        </Sheet>
      ) : null}
      {picking === 'mode' ? (
        <Sheet title={t('teamPermission')} onClose={() => setPicking(null)}>
          <ChoiceList
            choices={[{ value: '', label: t('teamPermissionFollow'), detail: t('teamPermissionFollowHint') }, ...modeOptions.map((mode) => ({ value: mode, label: modeName(draft.agent, mode), detail: modeDescription(draft.agent, mode) }))]}
            current={draft.permissionMode ?? ''}
            detailLines={3}
            onPick={(mode) => {
              const picked = modeOptions.find((each) => each === mode) ?? null
              setDraft((current) => ({ ...current, permissionMode: picked }))
              setPicking(null)
            }}
          />
        </Sheet>
      ) : null}
      {picking === 'model' && options ? (
        <Sheet title={t('model')} onClose={() => setPicking(null)}>
          <ChoiceList
            choices={options.models.map((each) => ({ value: each.id, label: each.label, detail: each.description }))}
            current={options.model?.id ?? null}
            onPick={(model) => { setDraft((current) => ({ ...current, model, effort: null, permissionMode: null })); setPicking(null) }}
          />
        </Sheet>
      ) : null}
      {picking === 'effort' && options ? (
        <Sheet title={t('effort')} onClose={() => setPicking(null)}>
          <ChoiceList
            choices={options.efforts.map((effort) => ({ value: effort, label: effortName(effort) }))}
            current={draft.effort}
            onPick={(effort) => { setDraft((current) => ({ ...current, effort })); setPicking(null) }}
          />
        </Sheet>
      ) : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  field: { gap: space.xs },
  input: { paddingHorizontal: 0, paddingVertical: space.xs, minHeight: 32 },
  instructions: { minHeight: 120, paddingHorizontal: 0, paddingVertical: space.xs },
  role: { minHeight: 72, paddingHorizontal: 0, paddingVertical: space.xs },
  divider: { height: StyleSheet.hairlineWidth }
})
