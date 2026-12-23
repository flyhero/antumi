import { memo } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { Pin } from 'lucide-react-native'
import type { Conversation, Discussion, DiscussionMember } from '@antumi/protocol'
import { discussionLine, discussionStatus } from '../discussion-progress'
import { discussionTime } from '../discussion-rows'
import { ago, t } from '../i18n'
import { folderName } from '../labels'
import { push } from '../navigation'
import { radius, space, type, useTheme } from '../theme'
import { requestText } from '../waiting-items'
import { useSavedFace } from './agent-face'
import { Elapsed, QuickAnswer, ROW_STATUS_INSET, rowStyles, useCommandRoom } from './conversation-row'
import { StatusGlyph, statusColor } from './status-glyph'
import { AgentTile, RowDivider, tap } from './ui'
import { useQuickAnswer } from './waiting'

// One group chat in the conversation list, read as a conversation's row is: the title and its
// time, where it stands and who speaks, then its members; a member's plain approval is answered
// under them.

// request: the first of the members' conversations that wait on the user; requests: how many do.
export const DiscussionRow = memo(function DiscussionRow({ discussion, request, requests, onActions, operate }: {
  discussion: Discussion
  request?: Conversation
  requests: number
  onActions?: (discussion: Discussion) => void
  operate: boolean
}) {
  const theme = useTheme()
  const status = discussionStatus(discussion, requests)
  const { word, text } = discussionLine(discussion, request ? { conversation: request, text: requestText(request) } : null, status)
  const title = discussion.title || t('untitled')
  const project = discussion.projectPaths[0]
  const about = [t('groupMembers', { count: discussion.members.length }), project ? folderName(project) : null].filter(Boolean).join(' · ')
  const open = () => { tap(); push({ name: 'discussion', id: discussion.id }) }
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={[title, t('groupChat'), discussion.pinnedAt !== null ? t('pinned') : null, word, text].filter(Boolean).join(' · ')}
      onLongPress={onActions ? () => onActions(discussion) : undefined} onPress={open}
      style={({ pressed }) => [rowStyles.row, { backgroundColor: pressed ? theme.press : theme.surface }]}>
      <RowDivider inset={ROW_STATUS_INSET} />
      <View style={rowStyles.status}><StatusGlyph status={status} /></View>
      <View style={rowStyles.main}>
        <View style={rowStyles.line1}>
          <Text style={[type.rowTitle, rowStyles.title, { color: theme.text }, status === 'waiting' && rowStyles.strong]} numberOfLines={1}>{title}</Text>
          {discussion.pinnedAt !== null ? <Pin size={12} color={theme.text3} /> : null}
          {status === 'running' && discussion.workingSince
            ? <Elapsed since={discussion.workingSince} />
            : <Text style={[type.meta, { color: theme.text3 }]}>{ago(Math.max(discussionTime(discussion), request?.updatedAt ?? 0))}</Text>}
        </View>
        {word || text ? (
          <Text style={[type.rowSub, { color: theme.textMuted }]} numberOfLines={1}>
            {word ? <Text style={[rowStyles.strong, { color: statusColor(theme, status) }]}>{word}</Text> : null}
            {word && text ? ' · ' : null}
            {text}
          </Text>
        ) : null}
        <View style={rowStyles.line3}>
          <View style={styles.marks}>{discussion.members.map((member, index) => <MemberTile key={member.id} member={member} first={index === 0} />)}</View>
          <Text style={[type.meta, rowStyles.shrink, { color: theme.text3 }]} numberOfLines={1}>{about}</Text>
          {request ? <OpenToAnswer conversation={request} operate={operate} onPress={open} /> : null}
        </View>
        {request ? <RowAnswer conversation={request} /> : null}
      </View>
    </Pressable>
  )
})

// Each mark over the one before it, parted by a ring in the row's own colour.
function MemberTile({ member, first }: { member: DiscussionMember; first: boolean }) {
  const theme = useTheme()
  const face = useSavedFace(member.profileId)
  return <View style={[styles.mark, { backgroundColor: theme.surface }, !first && styles.over]}><AgentTile agent={member.agent} face={face} /></View>
}

function OpenToAnswer({ conversation, operate, onPress }: { conversation: Conversation; operate: boolean; onPress: () => void }) {
  const theme = useTheme()
  const { opens } = useQuickAnswer(conversation, useCommandRoom(), operate)
  const question = conversation.chat?.request?.kind === 'question'
  if (!(question && operate) && !opens) return null
  return (
    <Pressable accessibilityRole="button" hitSlop={12} onPress={onPress} style={rowStyles.answer}>
      <Text style={[type.rowSub, rowStyles.strong, { color: theme.accent }]}>{t(question ? 'answer' : 'viewRequest')}</Text>
    </Pressable>
  )
}

function RowAnswer({ conversation }: { conversation: Conversation }) {
  // Keyed, so answering one member's request leaves nothing busy on the next one's.
  return <QuickAnswer key={conversation.chat?.request?.requestId ?? conversation.id} conversation={conversation} room={useCommandRoom()} />
}

const styles = StyleSheet.create({
  marks: { flexDirection: 'row', alignItems: 'center' },
  mark: { borderRadius: radius.tile, padding: 1 },
  over: { marginLeft: -space.xs }
})
