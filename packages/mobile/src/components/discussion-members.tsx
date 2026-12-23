import { memo, useMemo, useRef } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Check, X } from 'lucide-react-native'
import { memberLetter, type AgentKind, type Discussion, type DiscussionMember, type DiscussionPost } from '@antumi/protocol'
import { discussionSteps, memberSeat, memberStatusText, spokenMembers, type StepMark } from '../discussion-progress'
import { t } from '../i18n'
import { agentName, effortName, folderName } from '../labels'
import { radius, space, type, useTheme, type Theme } from '../theme'
import { useSavedFace } from './agent-face'
import { RingedAvatar } from './ringed-avatar'
import { Sheet } from './sheet'
import { AgentAvatar, ListGroup, Muted, RowDivider, SectionLabel, Tag, tap } from './ui'

// Who sits in a group chat: the strip under the bar with what each is at, the line of steps a
// review or research goes through, and the sheet with everything about them.

// A member's mark: its saved agent's face, or its agent's logo.
export const MemberMark = memo(function MemberMark({ agent, profileId, size }: { agent: AgentKind; profileId: string | null | undefined; size: number }) {
  return <AgentAvatar agent={agent} face={useSavedFace(profileId)} size={size} />
})

function memberColor(theme: Theme, status: DiscussionMember['status']): string {
  return status === 'working' ? theme.running : status === 'awaiting' ? theme.waiting : theme.text3
}

export function MemberStrip({ discussion, posts, onPress }: { discussion: Discussion; posts: readonly DiscussionPost[]; onPress: (member: DiscussionMember) => void }) {
  const theme = useTheme()
  const spoken = useMemo(() => spokenMembers(discussion, posts), [discussion, posts])
  return (
    <View style={[styles.strip, { borderBottomColor: theme.border }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.stripContent}>
        {discussion.members.map((member) => <StripMember key={member.id} member={member} status={memberStatusText(member, spoken)} onPress={onPress} />)}
      </ScrollView>
    </View>
  )
}

function StripMember({ member, status, onPress }: { member: DiscussionMember; status: string; onPress: (member: DiscussionMember) => void }) {
  const theme = useTheme()
  const face = useSavedFace(member.profileId)
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${member.name} · ${status}`} onPress={() => { tap(); onPress(member) }}
      style={({ pressed }) => [styles.stripMember, { opacity: pressed ? 0.6 : 1 }]}>
      <RingedAvatar agent={member.agent} face={face} size={36} status={member.status === 'working' ? 'running' : member.status === 'awaiting' ? 'waiting' : null} />
      <View style={styles.stripText}>
        <Text style={[type.caption, styles.strong, { color: theme.text }]} numberOfLines={1}>{member.name}</Text>
        <Text style={[type.tabLabel, { color: memberColor(theme, member.status) }]} numberOfLines={1}>{status}</Text>
      </View>
    </Pressable>
  )
}

// One line, the step under way kept in view as the steps before it add up.
export function StepLine({ discussion, posts }: { discussion: Discussion; posts: readonly DiscussionPost[] }) {
  const theme = useTheme()
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const steps = useMemo(() => discussionSteps(discussion, posts), [discussion, posts])
  if (steps.length === 0) return null
  return (
    <View style={[styles.steps, { borderBottomColor: theme.border }]}>
      <ScrollView ref={scroll} horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.stepsContent}
        onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}>
        {steps.map((step, index) => (
          <View key={step.key} style={styles.step}>
            {index > 0 ? <View style={[styles.link, { backgroundColor: theme.borderStrong }]} /> : null}
            <StepGlyph state={step.state} />
            <Text style={[type.meta, { color: step.state === 'current' ? theme.text : theme.textMuted }, step.state === 'current' && styles.strong]}>{step.label}</Text>
            {step.note ? <Text style={[type.meta, { color: theme.text3 }]}>{step.note}</Text> : null}
          </View>
        ))}
      </ScrollView>
    </View>
  )
}

function StepGlyph({ state }: { state: StepMark['state'] }) {
  const theme = useTheme()
  switch (state) {
    case 'done': return <Check size={13} color={theme.success} strokeWidth={2.4} />
    case 'failed': return <X size={13} color={theme.danger} strokeWidth={2.4} />
    case 'current': return <ActivityIndicator size={12} color={theme.running} />
    default: return <View style={[styles.todo, { borderColor: theme.text3 }]} />
  }
}

export function MembersSheet({ discussion, posts, onClose }: { discussion: Discussion; posts: readonly DiscussionPost[]; onClose: () => void }) {
  const theme = useTheme()
  const spoken = useMemo(() => spokenMembers(discussion, posts), [discussion, posts])
  return (
    <Sheet title={t('members')} onClose={onClose}>
      <ListGroup>
        {discussion.members.map((member) => {
          const seat = memberSeat(discussion, member.id)
          const letter = discussion.anonymous ? memberLetter(discussion, member.id) : null
          return (
            <View key={member.id} style={[styles.member, { backgroundColor: theme.surface }]}>
              <RowDivider inset={MEMBER_INSET} />
              <MemberMark agent={member.agent} profileId={member.profileId} size={MARK} />
              <View style={styles.memberText}>
                <View style={styles.memberHead}>
                  <Text style={[type.rowTitle, styles.shrink, styles.strong, { color: theme.text }]} numberOfLines={1}>{member.name}</Text>
                  {seat ? <Tag small value={seat} /> : null}
                  <Text style={[type.meta, styles.status, { color: memberColor(theme, member.status) }]}>{memberStatusText(member, spoken)}</Text>
                </View>
                <Text style={[type.rowSub, { color: theme.textMuted }]}>
                  {[agentName(member.agent), member.model, member.effort ? effortName(member.effort) : null, letter ? t('memberCode', { letter }) : null].filter(Boolean).join(' · ')}
                </Text>
                {member.role ? <Text selectable style={[type.rowSub, { color: theme.text }]}>{member.role}</Text> : null}
              </View>
            </View>
          )
        })}
      </ListGroup>
      {discussion.projectPaths.length > 0 ? (
        <View style={styles.section}>
          <SectionLabel title={t(discussion.projectPaths.length > 1 ? 'projects' : 'project')} />
          <View style={styles.projects}>{discussion.projectPaths.map((path) => <Tag key={path} value={folderName(path)} background={theme.surface} />)}</View>
        </View>
      ) : null}
      {discussion.anonymous ? (
        <View style={styles.section}>
          <SectionLabel title={t('anonymousReview')} />
          <Muted>{t('anonymousReviewHint')}</Muted>
        </View>
      ) : null}
    </Sheet>
  )
}

const MARK = 36
const MEMBER_INSET = 14 + MARK + space.md

const styles = StyleSheet.create({
  strong: { fontWeight: '600' },
  shrink: { flexShrink: 1 },
  strip: { borderBottomWidth: StyleSheet.hairlineWidth },
  stripContent: { flexGrow: 1, justifyContent: 'space-between', gap: space.md, paddingHorizontal: space.md, paddingBottom: space.sm },
  stripMember: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  // A long name gives way so its neighbours stay in sight; a status changing length moves none of them.
  stripText: { minWidth: 56, maxWidth: 104 },
  steps: { borderBottomWidth: StyleSheet.hairlineWidth },
  stepsContent: { alignItems: 'center', paddingHorizontal: space.lg, paddingVertical: space.sm },
  step: { flexDirection: 'row', alignItems: 'center', gap: space.xs },
  link: { width: space.md, height: 1, marginHorizontal: space.xs },
  todo: { width: 10, height: 10, borderRadius: radius.pill, borderWidth: 1.5 },
  member: { flexDirection: 'row', gap: space.md, paddingHorizontal: 14, paddingVertical: space.md },
  memberText: { flex: 1, minWidth: 0, gap: 2 },
  memberHead: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  status: { marginLeft: 'auto' },
  section: { gap: space.xs },
  projects: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }
})
