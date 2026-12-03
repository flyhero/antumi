import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import { ChevronDown, ChevronRight, MessageSquare, RefreshCw, Users } from 'lucide-react-native'
import type { AgentCall } from '@antumi/protocol'
import { Markdown } from '../components/markdown'
import { AgentAvatar, Button, Card, EmptyState, IconButton, Muted, Screen, tap } from '../components/ui'
import { strings, t } from '../i18n'
import { pop } from '../navigation'
import { openAgentCall, useSession, watchAgentCalls } from '../session'
import { space, type, useTheme } from '../theme'

function DelegationCard({ call, online }: { call: AgentCall; online: boolean }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const [opening, setOpening] = useState(false)
  const starting = call.state === 'queued' || call.state === 'starting'
  const color = call.state === 'awaiting' ? theme.waiting : call.state === 'failed' ? theme.danger
    : call.state === 'running' || call.state === 'starting' ? theme.running : call.state === 'completed' ? theme.success : theme.textMuted
  const waiting = call.state === 'queued' && call.waiting ? strings.delegationQueue[call.waiting] : null
  const open = async () => {
    setOpening(true)
    try { await openAgentCall(call) } finally { setOpening(false) }
  }
  return <Card>
    <Pressable accessibilityRole="button" accessibilityLabel={call.profile.name} accessibilityState={{ expanded }}
      onPress={() => { tap(); setExpanded(!expanded) }} style={styles.head}>
      <AgentAvatar agent={call.profile.agent} size={32} />
      <View style={styles.name}>
        <Text style={[type.rowTitle, { color: theme.text }]}>{call.profile.name}</Text>
        <Text style={[type.caption, { color }]}>{strings.delegationProgress[call.state]}</Text>
      </View>
      {call.state === 'running' || call.state === 'starting' ? <ActivityIndicator size="small" color={color} /> : null}
      {expanded ? <ChevronDown size={16} color={theme.textMuted} /> : <ChevronRight size={16} color={theme.textMuted} />}
    </Pressable>
    <Text selectable={expanded} numberOfLines={expanded ? undefined : 2} style={[type.secondary, { color: theme.textMuted }]}>{call.instruction}</Text>
    {call.error ? <Text selectable style={[type.secondary, { color: theme.danger }]}>{call.error}</Text> : null}
    {expanded && call.result ? <View style={styles.result}>
      <Muted>{t('delegationResult')}</Muted>
      <Markdown text={call.result} />
    </View> : null}
    {starting ? <Muted>{waiting ?? t('delegationStarting')}</Muted>
      : <Button label={t('openConversation')} icon={MessageSquare} disabled={!online} busy={opening} onPress={() => void open()} />}
  </Card>
}

type Snapshot = { calls: AgentCall[] | null; error: string | null }

export function DelegationsScreen({ id }: { id: string }) {
  const theme = useTheme()
  const status = useSession((s) => s.status)
  const welcome = useSession((s) => s.welcome)
  const computer = useSession((s) => s.current)
  const [retry, setRetry] = useState(0)
  const [snapshot, setSnapshot] = useState<Snapshot>({ calls: null, error: null })
  const online = status === 'online'
  useEffect(() => {
    setSnapshot({ calls: null, error: null })
    if (!online) return
    return watchAgentCalls(id, (calls) => setSnapshot({ calls, error: null }), (error) => setSnapshot((before) => ({ ...before, error })))
  }, [id, online, welcome, computer, retry])
  const calls = [...(snapshot.calls ?? [])].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
  return <Screen title={t('delegations')} onBack={() => pop()}
    actions={online && snapshot.error ? <IconButton icon={RefreshCw} label={t('retry')} onPress={() => setRetry((value) => value + 1)} /> : null}>
    {snapshot.error ? <Text accessibilityRole="alert" style={[type.secondary, { color: theme.danger }]}>{snapshot.error}</Text>
      : online && snapshot.calls === null ? <Muted>{t('loadingDelegations')}</Muted>
      : snapshot.calls?.length === 0 ? <EmptyState icon={Users} title={t('noDelegations')} /> : null}
    {calls.map((call) => <DelegationCard key={call.id} call={call} online={online} />)}
  </Screen>
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  name: { flex: 1, gap: space.xs },
  result: { gap: space.sm }
})
