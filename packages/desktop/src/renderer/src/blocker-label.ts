import type { AgentKind } from '@antumi/protocol'
import { t } from './i18n'
import { agentLabel } from './labels'
import type { useCore } from './core-store'

type Named = Pick<ReturnType<typeof useCore.getState>, 'terminals' | 'conversations' | 'tasks'>

// A session that keeps the backend from being replaced, as the app shows it: its terminal, task or conversation.
export function describeBlocker({ sessionId, agent }: { sessionId: string; agent?: AgentKind | undefined }, { terminals, conversations, tasks }: Named) {
  const terminal = terminals.find((each) => each.sessionId === sessionId)
  const conversation = Object.values(conversations).find((each) => each.sessionId === sessionId)
  const task = conversation?.taskId ? tasks[conversation.taskId] : null
  const label = terminal ? t('AppUpdate.blockerTerminal', { title: terminal.title })
    : task ? t('AppUpdate.blockerTask', { title: task.title })
    : conversation ? t('AppUpdate.blockerConversation', { title: conversation.title })
    : [agent ? t('AppUpdate.blockerAgent', { agent: agentLabel(agent) }) : t('AppUpdate.blockerUnknown'), sessionId].join(' · ')
  return { sessionId, label, terminal, conversation }
}
