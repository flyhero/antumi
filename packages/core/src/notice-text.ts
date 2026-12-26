import { homedir } from 'node:os'
import path from 'node:path'
import { openRequestOf, type Conversation, type ConversationAlert, type RemoteNotice } from '@antumi/protocol'
import { redact, withoutMachinePaths } from './channel-output'
import { noticeExcerpt } from './notice-excerpt'

export type TurnReply = (conversationId: string, turn: { stageId: string; id: string }) => string

export const alertText = {
  waiting: '在等你确认或回答',
  finished: '本轮结束了',
  finishedAsking: '本轮结束，并留了一个问题',
  crashed: 'Agent 意外退出了',
  workFailed: '工作失败了',
  remoteWork: '跨机工作提醒'
}

export const pushText = (alert: Exclude<keyof typeof alertText, 'remoteWork'>) => (alert === 'crashed' ? '有会话的 ' : '有会话') + alertText[alert]

const REMOTE_EVENT_TEXT: Record<RemoteNotice['event'], string> = {
  waitExpired: '等待远端主人类处理超时',
  autoConfirmed: '等待超时，已按预设自动确认',
  queueTimedOut: '远端离线，排队超时',
  unreachable: '远端工作失联'
}

// A remote timeout notice (FR-04/FR-06, MC-01): event, work, member, waited time, peer and the
// place to handle it. Instructions and project paths never leave this node.
export function remoteNoticeText(notice: RemoteNotice, detailed: boolean): string {
  const heading = `Antumi：${REMOTE_EVENT_TEXT[notice.event]}`
  if (!detailed) return heading
  const lines = [heading]
  const subject = [notice.memberName, notice.peerName].filter(Boolean).join(' · ')
  if (subject) lines.push(redact(subject).text)
  lines.push(`工作 ${notice.workId.slice(0, 8)}`)
  if (notice.waitedMs !== undefined) lines.push(`已等待 ${Math.max(1, Math.round(notice.waitedMs / 60_000))} 分钟`)
  lines.push('在 Antumi 电脑的「节点活动」页处理')
  return lines.join('\n')
}

export function noticeTitle(conversation: Conversation, sanitize = false): string {
  return sanitize ? quoted(conversation, conversation.title) : conversation.title.slice(0, 200)
}

// Only a question or the final reply. An approval's command stays on the computer.
export function harmonyBody(conversation: Conversation, alert: ConversationAlert, turnReply?: TurnReply): string {
  const request = openRequestOf(conversation)
  const question = () => (request?.kind === 'question' ? quoted(conversation, request.title) : '')
  switch (alert) {
    case 'crashed':
      return 'Agent 意外退出了'
    case 'waiting': {
      const asked = question()
      return asked ? `等你回答：${asked}` : '在等你确认或回答'
    }
    case 'finishedAsking': {
      const asked = question()
      return asked ? `留了一个问题：${asked}` : '本轮结束，留了一个问题'
    }
    case 'finished': {
      const turn = conversation.lastTurn
      const reply = turn ? turnReply?.(conversation.id, turn) : ''
      return (reply && quoted(conversation, reply)) || '本轮结束了'
    }
  }
}

// Without anything that looks like a secret, or where things are on this computer.
function quoted(conversation: Conversation, text: string): string {
  const roots = conversation.projectPaths.map((root) => ({ root, name: path.basename(root) }))
  return noticeExcerpt(redact(withoutMachinePaths(text, homedir(), roots)).text)
}
