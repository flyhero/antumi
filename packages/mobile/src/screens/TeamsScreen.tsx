import { useMemo, useState } from 'react'
import { StyleSheet, Text } from 'react-native'
import { Archive, Pencil, Plus, RotateCcw, Users } from 'lucide-react-native'
import { type Squad } from '@antumi/protocol'
import { AgentAvatar, Card, EmptyState, FloatingButton, IconButton, ListGroup, ListRow, Muted, Screen, SectionLabel } from '../components/ui'
import { askConfirm } from '../components/confirm'
import { t } from '../i18n'
import { agentName, modeName } from '../labels'
import { pop, push } from '../navigation'
import { archiveSquad, canOperate, refresh, teamsSupported, useSession } from '../session'
import { resolvedMember } from '../team-edit'
import { space, type, useTheme } from '../theme'

const leaderOf = (squad: Squad) => squad.members.find((member) => member.id === squad.leaderId) ?? null

function rosterText(squad: Squad): string {
  const others = squad.members.filter((member) => member.id !== squad.leaderId)
  return t('teamRoster', {
    count: others.length,
    developers: others.filter((member) => member.capability === 'develop').length,
    readers: others.filter((member) => member.capability === 'readOnly').length
  })
}

function TeamRow({ squad }: { squad: Squad }) {
  const profiles = useSession((state) => state.agents) ?? []
  const profileMap = useMemo(() => Object.fromEntries(profiles.map((profile) => [profile.id, profile])), [profiles])
  const leader = leaderOf(squad)
  const selected = leader ?? squad.members[0]
  const agent = selected ? resolvedMember(selected, profileMap).agent : 'claude'
  return (
    <ListRow
      leading={<AgentAvatar agent={agent} />}
      title={squad.name}
      subtitle={squad.description?.trim() || rosterText(squad)}
      subtitleLines={2}
      onPress={() => push({ name: 'team', id: squad.id })}
    />
  )
}

// What teams this computer has, active ones first. A phone that operates may make one here.
export function TeamsScreen() {
  const squads = useSession((state) => state.squads)
  const online = useSession((state) => state.status === 'online')
  const supported = useSession(teamsSupported)
  const canManage = online && canOperate() && supported
  const groups = useMemo(() => {
    const all = [...(squads ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)
    return { active: all.filter((squad) => squad.archivedAt === null), archived: all.filter((squad) => squad.archivedAt !== null) }
  }, [squads])
  if (!supported) return <Screen title={t('teams')} onBack={() => pop()}><Muted>{t('teamManagementUnsupported')}</Muted></Screen>
  return (
    <Screen large title={t('teams')} onBack={() => pop()} onRefresh={online ? refresh : undefined}
      floating={canManage ? <FloatingButton icon={Plus} label={t('newTeam')} onPress={() => push({ name: 'teamForm' })} /> : undefined}>
      {squads === null ? <Muted>{t('teamLoading')}</Muted> : groups.active.length === 0 && groups.archived.length === 0 ? <EmptyState icon={Users} title={t('noTeams')} /> : <>
        {groups.active.length > 0 ? <ListGroup title={`${t('teamsInUse')} · ${groups.active.length}`}>
          {groups.active.map((squad) => <TeamRow key={squad.id} squad={squad} />)}
        </ListGroup> : null}
        {groups.archived.length > 0 ? <ListGroup title={`${t('teamsArchived')} · ${groups.archived.length}`}>
          {groups.archived.map((squad) => <TeamRow key={squad.id} squad={squad} />)}
        </ListGroup> : null}
      </>}
    </Screen>
  )
}

// One team: its purpose, lead, members and instructions. Editing, archiving and restoring are the
// phone's where the computer allows it.
export function TeamScreen({ id }: { id: string }) {
  const theme = useTheme()
  const squad = useSession((state) => state.squads?.find((each) => each.id === id))
  const squads = useSession((state) => state.squads)
  const profiles = useSession((state) => state.agents) ?? []
  const online = useSession((state) => state.status === 'online')
  const supported = useSession(teamsSupported)
  const [busy, setBusy] = useState(false)
  const canManage = online && canOperate() && supported
  if (!squad && squads === null) return <Screen title={t('teams')} onBack={() => pop()}><Muted>{t('teamLoading')}</Muted></Screen>
  if (!squad) return <Screen title={t('teams')} onBack={() => pop()}><EmptyState icon={Users} title={t('noTeams')} /></Screen>
  const profileMap = Object.fromEntries(profiles.map((profile) => [profile.id, profile]))
  const leader = leaderOf(squad)
  const resolvedLeader = leader ? resolvedMember(leader, profileMap) : null
  const archive = async (archived: boolean) => {
    if (busy) return
    if (!archived) {
      const confirmed = await askConfirm({ title: t('teamArchiveConfirmTitle'), message: t('teamArchiveConfirm', { name: squad.name }), confirm: t('teamArchive') })
      if (!confirmed) return
    }
    setBusy(true)
    await archiveSquad(squad.id, archived)
    setBusy(false)
  }
  return (
    <Screen
      title={squad.name}
      subtitle={squad.archivedAt !== null ? t('teamArchived') : squad.description?.trim() || rosterText(squad)}
      onBack={() => pop()}
      onRefresh={online ? refresh : undefined}
      actions={canManage && squad.archivedAt === null ? <IconButton icon={Pencil} label={t('teamEdit')} onPress={() => push({ name: 'teamForm', id: squad.id })} /> : null}
    >
      <ListGroup title={t('teamConfiguration')}>
        <ListRow title={t('teamDescription')} subtitle={squad.description?.trim() || t('teamNoDescription')} subtitleLines={2} chevron={false} />
        <ListRow leading={<AgentAvatar agent={resolvedLeader?.agent ?? 'claude'} size={32} />} title={t('teamLeader')} subtitle={resolvedLeader?.name ?? t('teamMember')} subtitleLines={1} chevron={false} />
        <ListRow leading={<Users size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('teamMembers')} trailing={<Text style={[type.secondary, { color: theme.textMuted }]}>{squad.members.length}</Text>} chevron={false} />
      </ListGroup>
      <ListGroup title={t('teamMembers')}>
        {squad.members.map((member) => {
          const resolved = resolvedMember(member, profileMap)
          return (
          <ListRow
            key={member.id}
            leading={<AgentAvatar agent={resolved.agent} />}
            title={member.id === squad.leaderId ? `${member.name} · ${t('teamLeader')}` : member.name}
            subtitle={[
              member.capability === 'develop' ? t('agentDevelop') : t('agentReadOnly'),
              agentName(resolved.agent),
              resolved.model ?? t('agentDefault'),
              member.permissionMode && member.id !== squad.leaderId ? modeName(resolved.agent, member.permissionMode) : null,
              member.role
            ].filter(Boolean).join(' · ')}
            subtitleLines={2}
            chevron={false}
          />
          )
        })}
      </ListGroup>
      <SectionLabel title={t('teamInstructions')} />
      <Card style={styles.instructions}><Text style={[type.body, { color: squad.instructions ? theme.text : theme.textMuted }]}>{squad.instructions || t('teamNoInstructions')}</Text></Card>
      {canManage ? <ListGroup title={t('agentManage')}>
        {squad.archivedAt === null
          ? <ListRow leading={<Archive size={20} color={theme.textMuted} strokeWidth={1.8} />} title={t('teamArchive')} subtitle={t('teamArchiveHint')} onPress={busy ? undefined : () => void archive(true)} />
          : <ListRow leading={<RotateCcw size={20} color={theme.accent} strokeWidth={1.8} />} title={t('teamRestore')} onPress={busy ? undefined : () => void archive(false)} />}
      </ListGroup> : null}
    </Screen>
  )
}

const styles = StyleSheet.create({
  instructions: { padding: space.lg }
})
