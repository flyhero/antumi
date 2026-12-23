import { memo, useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg'
import type { AgentKind, ChatImage, DiscussionPost, DiscussionTextFile } from '@antumi/protocol'
import { closingPost, failedPost } from '../discussion-blocks'
import type { DiscussionDelivery } from '../discussion-deliveries'
import { clock, locale, t } from '../i18n'
import { radius, space, type, useTheme } from '../theme'
import { AssistantText, ChatImageView } from './chat'
import { DiscussionFileCard } from './discussion-files'
import { MemberMark } from './discussion-members'
import { StatusGlyph } from './status-glyph'
import { tap } from './ui'

// What is said in a group chat, one row each. Every one is memoized on what it shows, as a member's
// status changes the whole group but none of what was written.

// The line between two rounds, and Antumi's own words.
export const DiscussionLine = memo(function DiscussionLine({ text }: { text: string }) {
  const theme = useTheme()
  return <Text style={[type.meta, styles.line, { color: theme.text3 }]}>{text}</Text>
})

export const UserPost = memo(function UserPost({ discussionId, postId, text, images = NO_IMAGES, files = NO_FILES }: {
  discussionId: string
  // Null for a message still on its way, which has no files.
  postId: string | null
  text: string
  images?: readonly Pick<ChatImage, 'id' | 'width' | 'height'>[]
  files?: readonly DiscussionTextFile[]
}) {
  const theme = useTheme()
  return (
    <View style={styles.user}>
      {images.length > 0 ? <View style={styles.attachments}>{images.map((image) => <ChatImageView key={image.id} image={image} />)}</View> : null}
      {postId && files.length > 0 ? <View style={styles.attachments}>{files.map((file) => <DiscussionFileCard key={file.id} discussionId={discussionId} postId={postId} file={file} />)}</View> : null}
      {text ? <View style={[styles.bubble, { backgroundColor: theme.userBubble }]}><Text selectable style={[type.chatBody, { color: theme.text }]}>{text}</Text></View> : null}
    </View>
  )
})
const NO_IMAGES: readonly ChatImage[] = []
const NO_FILES: readonly DiscussionTextFile[] = []

// What the user has just said, until the computer's own post takes its place.
export const DeliveryPost = memo(function DeliveryPost({ discussionId, delivery, online, onRetry, onPutBack }: {
  discussionId: string; delivery: DiscussionDelivery; online: boolean; onRetry: (ref: string) => void; onPutBack: (ref: string) => void
}) {
  const theme = useTheme()
  const failed = delivery.phase === 'failed'
  return (
    <View style={styles.delivery}>
      <UserPost discussionId={discussionId} postId={null} text={delivery.text} images={delivery.images} />
      <View style={styles.deliveryState}>
        {failed ? null : <ActivityIndicator size="small" color={theme.textMuted} />}
        <Text style={[type.caption, styles.shrink, { color: failed ? theme.danger : theme.textMuted }]}>
          {!failed ? t('messageSending') : delivery.uncertain ? t('discussionSendUnsure') : [t('messageNotSentShort'), delivery.error].filter(Boolean).join(' · ')}
        </Text>
      </View>
      {/* Offline, a send that went unanswered may be in after all: its posts are read again first. */}
      {failed && online ? (
        <View style={styles.deliveryState}>
          <DeliveryAction label={t('putBack')} onPress={() => onPutBack(delivery.ref)} />
          <DeliveryAction label={t('retry')} onPress={() => onRetry(delivery.ref)} />
        </View>
      ) : null}
    </View>
  )
})

function DeliveryAction({ label, onPress }: { label: string; onPress: () => void }) {
  const theme = useTheme()
  return (
    <Pressable accessibilityRole="button" hitSlop={space.sm} onPress={() => { tap(); onPress() }} style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}>
      <Text style={[type.caption, styles.strong, { color: theme.accent }]}>{label}</Text>
    </Pressable>
  )
}

// tag: the seat or part of the member; left: it is no longer in the group; awaiting: its turn waits
// on the user. onOpen gets how much taller the post becomes, for the list to stay where it was read.
export const MemberPost = memo(function MemberPost({ post, name, agent, profileId, tag, left, awaiting, title, open, onOpen, onFold }: {
  post: DiscussionPost
  name: string
  agent: AgentKind | null
  profileId: string | null
  tag: string | null
  left: boolean
  awaiting: boolean
  // What a closing post is, as its card's tag.
  title: string | null
  open: boolean
  onOpen: (id: string, grows: number) => void
  onFold: (id: string) => void
}) {
  const theme = useTheme()
  const pending = post.state === 'pending'
  const closing = closingPost(post)
  const verdict = post.stage === 'review' && post.state === 'done' ? post.verdict : null
  const head = (
    <View style={styles.head}>
      {agent ? <MemberMark agent={agent} profileId={profileId} size={24} /> : null}
      <Text style={[type.secondary, styles.strong, styles.shrink, { color: theme.text }]} numberOfLines={1}>{name}</Text>
      {title ? <PostTag text={title} /> : tag ? <PostTag text={tag} /> : null}
      {left ? <PostTag text={t('formerMember')} /> : null}
      {post.kind === 'reply' ? <PostTag text={t('answerToYou')} /> : null}
      {verdict ? <PostTag text={t(verdict === 'pass' ? 'verdictPass' : 'verdictChange')} tone={verdict} /> : null}
      {pending ? (
        <View style={styles.pending}>
          {awaiting ? null : <StatusGlyph status="running" />}
          <Text style={[type.caption, styles.shrink, { color: awaiting ? theme.waiting : theme.running }]} numberOfLines={1}>{t(awaiting ? 'awaitingBelow' : 'speaking')}</Text>
        </View>
      ) : <Text style={[type.meta, styles.time, { color: theme.text3 }]}>{postTime(post.createdAt)}</Text>}
    </View>
  )
  if (pending) return head
  if (closing) {
    return (
      <View style={[styles.closing, { backgroundColor: theme.surface, borderColor: theme.border }]}>
        {head}
        <AssistantText text={post.text} />
        <PostImages post={post} />
      </View>
    )
  }
  const failed = post.state === 'failed' ? failedPost(post.error) : null
  return (
    <View style={styles.post}>
      {head}
      {failed ? <Text style={[type.secondary, { color: theme.danger }]}>{t('postFailed', { reason: failed.reason })}</Text> : null}
      {failed?.detail ? <Text selectable style={[type.caption, { color: theme.textMuted }]} numberOfLines={6}>{failed.detail}</Text> : null}
      {post.text ? <Folding id={post.id} open={open} onOpen={onOpen} onFold={onFold}><AssistantText text={post.text} /></Folding> : null}
      <PostImages post={post} />
    </View>
  )
})

function PostImages({ post }: { post: DiscussionPost }) {
  if (!post.images?.length) return null
  return <View style={styles.images}>{post.images.map((image) => <ChatImageView key={image.id} image={image} />)}</View>
}

function PostTag({ text, tone }: { text: string; tone?: 'pass' | 'change' }) {
  const theme = useTheme()
  const color = tone === 'pass' ? theme.success : tone === 'change' ? theme.waiting : theme.textMuted
  return (
    <View style={[styles.tag, { backgroundColor: tone === 'pass' ? theme.successSoft : tone === 'change' ? theme.waitingSoft : theme.raised }]}>
      <Text style={[type.tabLabel, { color }]} numberOfLines={1}>{text}</Text>
    </View>
  )
}

// A long post cut to its first lines until opened. Clipped from the first frame, to as much as the
// cut and its button take together, so finding out that it is long moves nothing.
function Folding({ id, open, onOpen, onFold, children }: { id: string; open: boolean; onOpen: (id: string, grows: number) => void; onFold: (id: string) => void; children: ReactNode }) {
  const theme = useTheme()
  const [height, setHeight] = useState(0)
  // One already opened is known to be long before it is measured again.
  const long = open || height > FOLD + BUTTON
  return (
    <View>
      <View style={[styles.clip, !open && { maxHeight: long ? FOLD : FOLD + BUTTON }]}>
        <View onLayout={({ nativeEvent: { layout } }) => setHeight(Math.round(layout.height))}>{children}</View>
        {long && !open ? <Fade color={theme.bg} /> : null}
      </View>
      {long ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={space.sm} style={styles.fold}
          onPress={() => { tap(); if (open) onFold(id); else onOpen(id, height - FOLD) }}>
          <Text style={[type.caption, styles.strong, { color: theme.accent }]}>{t(open ? 'foldText' : 'showFullText')}</Text>
        </Pressable>
      ) : null}
    </View>
  )
}

function Fade({ color }: { color: string }) {
  return (
    <View pointerEvents="none" style={styles.fade}>
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
            <Stop offset="0" stopColor={color} stopOpacity={0} />
            <Stop offset="1" stopColor={color} stopOpacity={1} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#fade)" />
      </Svg>
    </View>
  )
}

// The hour alone today, the date with it on another day.
function postTime(at: number): string {
  const day = new Date(at)
  if (day.toDateString() !== new Date().toDateString()) return clock(at)
  return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', { hour: 'numeric', minute: '2-digit' }).format(day)
}

// Seven lines of a post, and the button under them.
const FOLD = 168
const BUTTON = 30

const styles = StyleSheet.create({
  shrink: { flexShrink: 1 },
  strong: { fontWeight: '600' },
  line: { textAlign: 'center', paddingVertical: space.xs, paddingHorizontal: space.lg },
  user: { alignItems: 'flex-end', gap: space.xs },
  attachments: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs, justifyContent: 'flex-end' },
  bubble: { maxWidth: '86%', paddingHorizontal: 14, paddingVertical: 10, borderRadius: radius.group },
  delivery: { gap: space.xs },
  deliveryState: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: space.md },
  post: { gap: space.sm },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm, minHeight: 24 },
  time: { marginLeft: 'auto' },
  pending: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 },
  tag: { borderRadius: radius.sm, paddingHorizontal: 6, paddingVertical: 1, flexShrink: 0, maxWidth: 140 },
  closing: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.group, padding: 14, gap: space.sm },
  images: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs },
  clip: { overflow: 'hidden' },
  fade: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 48 },
  fold: { height: BUTTON, justifyContent: 'center', alignSelf: 'flex-start' }
})
