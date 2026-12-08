import { useEffect, useState } from 'react'
import { StyleSheet, Text, TextInput, View } from 'react-native'
import { Bot, Check, ShieldCheck, SlidersHorizontal } from 'lucide-react-native'
import { agentMode, type AgentKind } from '@antumi/protocol'
import { askConfirm } from '../components/confirm'
import { AgentPicker, StartOptionsGroup, useReadyAgents, useStartOptions } from '../components/pickers'
import { ChoiceList, Sheet } from '../components/sheet'
import { Button, Card, EmptyState, ListGroup, ListRow, Muted, Screen, confirmTap } from '../components/ui'
import { agentProfileEditOf, agentProfileFields, agentProfileModes, type AgentProfileEdit } from '../agent-profile-edit'
import { t } from '../i18n'
import { agentName, modeDescription, modeName } from '../labels'
import { pop } from '../navigation'
import { agentManagementSupported, canOperate, saveAgentProfile, useSession } from '../session'
import { space, type, useTheme } from '../theme'

// A saved agent's own page on the phone: the part of it that makes sense away from its projects,
// skills and chat platforms. Everything else stays as the computer has it.
export function AgentFormScreen({ id }: { id?: string }) {
  const theme = useTheme()
  const agents = useSession((s) => s.agents)
  const online = useSession((s) => s.status === 'online')
  const management = useSession(agentManagementSupported)
  const profile = id ? agents?.find((each) => each.id === id) ?? null : null
  const [edit, setEdit] = useState<AgentProfileEdit>(() => agentProfileEditOf(profile))
  const [loaded, setLoaded] = useState(Boolean(profile))
  const [picking, setPicking] = useState<'capability' | 'mode' | null>(null)
  const [busy, setBusy] = useState(false)
  const ready = useReadyAgents()
  // A profile that arrives after the page opened: its values replace the blank form once.
  useEffect(() => {
    if (loaded || !profile) return
    setEdit(agentProfileEditOf(profile))
    setLoaded(true)
  }, [loaded, profile])
  // A new agent starts on an engine this computer has ready.
  useEffect(() => {
    if (profile || !ready.agents?.length || ready.agents.includes(edit.agent)) return
    const first = ready.agents[0]!
    setEdit((current) => ({
      ...current, agent: first,
      mode: current.mode && agentProfileModes(first).includes(current.mode) ? current.mode : null
    }))
  }, [edit.agent, profile, ready.agents])
  const engines = ready.agents === null ? null : ready.agents.includes(edit.agent) ? ready.agents : [edit.agent, ...ready.agents]
  const modes = agentProfileModes(edit.agent)
  const showMode = edit.capability === 'develop' && modes.length > 0
  const capabilities: AgentProfileEdit['capability'][] = ['readOnly', 'develop']
  const sameEngine = Boolean(profile && edit.agent === profile.agent)
  const options = useStartOptions(edit.agent, sameEngine && profile
    ? { modelProvider: profile.modelProvider, model: profile.model, effort: profile.effort }
    : {}, false)
  const supported = management && canOperate()
  const canSave = supported && online && edit.name.trim() !== '' && options !== null && !options.loading
    && (profile !== null || Boolean(ready.agents?.includes(edit.agent)))
  const pickEngine = (agent: AgentKind) => {
    setEdit((current) => ({
      ...current, agent,
      mode: current.mode && agentProfileModes(agent).includes(current.mode) ? current.mode : null
    }))
  }
  const save = async () => {
    if (!canSave || !options || busy) return
    confirmTap()
    const before = profile ? agentMode(profile) : null
    if (edit.mode === 'bypass' && before !== 'bypass') {
      const allow = await askConfirm({
        title: t('agentBypassTitle'),
        message: t('agentBypassConfirm', { name: edit.name.trim() }),
        confirm: t('agentBypassAllow'),
        danger: true
      })
      if (!allow) return
    }
    setBusy(true)
    const kept = sameEngine ? profile : null
    const keptModel = kept?.model ?? null
    const model = options.picked.model
      ?? (options.models.length === 0 || options.models.some((each) => each.id === keptModel) ? keptModel : null)
    const effort = options.picked.effort
      ?? (options.efforts.length === 0 ? kept?.effort ?? null : options.effort)
    const saved = await saveAgentProfile(agentProfileFields(profile, { ...edit, model, effort, modelProvider: options.modelProvider ?? null }), profile?.id)
    setBusy(false)
    if (saved) pop()
  }
  const title = profile ? t('editAgent') : t('newAgent')
  if (id && agents === null) return <Screen title={title} onBack={() => pop()}><Muted>{t('loadingAgents')}</Muted></Screen>
  if (id && !profile) return <Screen title={title} onBack={() => pop()}><EmptyState icon={Bot} title={t('noSavedAgents')} /></Screen>
  if (!management) return <Screen title={title} onBack={() => pop()}><Muted>{t('agentManagementUnsupported')}</Muted></Screen>
  if (!canOperate()) return <Screen title={title} onBack={() => pop()}><Muted>{t('agentManagementNeedsOperate')}</Muted></Screen>
  if (!profile && ready.agents?.length === 0) return <Screen title={title} onBack={() => pop()}><EmptyState icon={Bot} title={t('agentNoReadyAgents')} /></Screen>
  const modeLabel = edit.mode ? modeName(edit.agent, edit.mode) : t('agentModeCaller')
  const modeHint = edit.mode ? modeDescription(edit.agent, edit.mode) ?? modeLabel : t('agentModeCallerHint')
  return (
    <Screen title={title} subtitle={profile ? agentName(profile.agent) : undefined} onBack={() => pop()}>
      <Card>
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('agentName')}</Text>
          <TextInput
            accessibilityLabel={t('agentName')}
            style={[type.rowTitle, styles.input, { color: theme.text }]}
            placeholder={t('agentNamePlaceholder')}
            placeholderTextColor={theme.text3}
            value={edit.name}
            onChangeText={(name) => setEdit((current) => ({ ...current, name }))}
            maxLength={60}
            autoFocus={!profile}
            returnKeyType="next"
          />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('agentDescription')}</Text>
          <TextInput
            accessibilityLabel={t('agentDescription')}
            style={[type.body, styles.input, { color: theme.text }]}
            placeholder={t('agentDescriptionPlaceholder')}
            placeholderTextColor={theme.text3}
            value={edit.description}
            onChangeText={(description) => setEdit((current) => ({ ...current, description }))}
            maxLength={2000}
            multiline
          />
        </View>
        <View style={[styles.divider, { backgroundColor: theme.border }]} />
        <View style={styles.field}>
          <Text style={[type.caption, { color: theme.textMuted }]}>{t('agentInstructions')}</Text>
          <TextInput
            accessibilityLabel={t('agentInstructions')}
            style={[type.body, styles.instructions, { color: theme.text }]}
            placeholder={t('agentInstructionsPlaceholder')}
            placeholderTextColor={theme.text3}
            value={edit.instructions}
            onChangeText={(instructions) => setEdit((current) => ({ ...current, instructions }))}
            maxLength={20000}
            multiline
            textAlignVertical="top"
          />
        </View>
      </Card>
      <AgentPicker title={t('agentEngine')} agents={engines} agent={edit.agent} onPick={pickEngine} failed={ready.agentsFailed} onRetry={ready.retryAgents} />
      <ListGroup title={t('agentConfiguration')}>
        <ListRow
          leading={<SlidersHorizontal size={20} color={theme.textMuted} strokeWidth={1.8} />}
          title={t('agentCapability')}
          subtitle={edit.capability === 'develop' ? t('agentDevelopHint') : t('agentReadOnlyHint')}
          trailing={<Text style={[type.secondary, styles.value, { color: theme.textMuted }]}>{edit.capability === 'develop' ? t('agentDevelop') : t('agentReadOnly')}</Text>}
          onPress={() => setPicking('capability')}
        />
        {showMode ? (
          <ListRow
            leading={<ShieldCheck size={20} color={edit.mode === 'bypass' ? theme.danger : theme.textMuted} strokeWidth={1.8} />}
            title={t('agentMode')}
            subtitle={modeHint}
            subtitleTone={edit.mode === 'bypass' ? 'danger' : 'muted'}
            subtitleLines={3}
            trailing={<Text style={[type.secondary, styles.value, { color: edit.mode === 'bypass' ? theme.danger : theme.textMuted }]}>{modeLabel}</Text>}
            onPress={() => setPicking('mode')}
          />
        ) : null}
      </ListGroup>
      {options ? <StartOptionsGroup agent={edit.agent} options={options} showMode={false} /> : null}
      <Muted>{t('agentMoreOnComputer')}</Muted>
      <Button label={t('agentSave')} kind="primary" icon={Check} wide busy={busy} disabled={!canSave} onPress={() => void save()} />
      {picking === 'capability' ? (
        <Sheet title={t('agentCapability')} onClose={() => setPicking(null)}>
          <ChoiceList
            choices={capabilities.map((capability) => ({
              value: capability,
              label: capability === 'develop' ? t('agentDevelop') : t('agentReadOnly'),
              detail: capability === 'develop' ? t('agentDevelopHint') : t('agentReadOnlyHint')
            }))}
            current={edit.capability}
            onPick={(capability) => {
              if (capability === 'readOnly' || capability === 'develop') setEdit((current) => ({ ...current, capability, ...(capability === 'develop' ? {} : { mode: null }) }))
              setPicking(null)
            }}
          />
        </Sheet>
      ) : null}
      {picking === 'mode' ? (
        <Sheet title={t('agentMode')} onClose={() => setPicking(null)}>
          <ChoiceList
            choices={[
              { value: '', label: t('agentModeCaller'), detail: t('agentModeCallerHint') },
              ...modes.map((mode) => ({ value: mode, label: modeName(edit.agent, mode), detail: modeDescription(edit.agent, mode) }))
            ]}
            current={edit.mode ?? ''}
            detailLines={3}
            onPick={(mode) => {
              setEdit((current) => ({ ...current, mode: modes.find((each) => each === mode) ?? null }))
              setPicking(null)
            }}
          />
        </Sheet>
      ) : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  field: { gap: space.xs },
  input: { paddingHorizontal: 0, paddingVertical: space.xs, minHeight: 32 },
  instructions: { minHeight: 168, paddingHorizontal: 0, paddingVertical: space.xs },
  divider: { height: StyleSheet.hairlineWidth },
  value: { maxWidth: 140, textAlign: 'right' }
})
