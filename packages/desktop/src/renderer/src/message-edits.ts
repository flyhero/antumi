import { create } from 'zustand'
import type { ChatItem, FileRewind } from '@antumi/protocol'
import { perform } from './core-store'
import { offerDraft } from './chat-drafts'
import { forkConversation } from './components/ConversationActions'
import { askConfirm } from './confirm-dialog'
import { t } from './i18n'

// A message of the user's being edited where it is, in a chat's input: which one, and whether its
// agent can put back the files it changed since (files), with what that would change where it
// said (preview). restoreFiles: the user asked for it.
export type MessageEdit = { stageId: string; itemId: string; files: boolean; preview: FileRewind | null; restoreFiles: boolean }

const useEdits = create<Record<string, MessageEdit>>()(() => ({}))

export function messageEditOf(conversationId: string): MessageEdit | null {
  return useEdits.getState()[conversationId] ?? null
}

export function useMessageEdit(conversationId: string): MessageEdit | null {
  return useEdits((s) => s[conversationId] ?? null)
}

export function setRestoreFiles(conversationId: string, restoreFiles: boolean): void {
  useEdits.setState((s) => (s[conversationId] ? { [conversationId]: { ...s[conversationId], restoreFiles } } : s))
}

export function endMessageEdit(conversationId: string): void {
  useEdits.setState((s) => { const { [conversationId]: _ended, ...rest } = s; return rest }, true)
}

// Where core can take the chat back to just before the message, it goes into the input to change
// and send again in its place; elsewhere the chat forks before it, the message in the new input.
export async function editMessage(conversationId: string, item: Extract<ChatItem, { kind: 'user' }>): Promise<void> {
  const check = await perform((rpc) => rpc.call('conversations.rewindCheck', { id: conversationId, stageId: item.stageId, itemId: item.id }))
  if (!check) return
  if (!check.inPlace) {
    if (await askConfirm({ message: t('MessageEdit.forkInstead', { reason: check.reason ?? '' }), confirm: t('MessageEdit.fork') })) await forkConversation(conversationId, item)
    return
  }
  // The draft first: the input takes it as the edit begins.
  offerDraft(conversationId, { text: item.text, images: item.images, references: item.references })
  useEdits.setState({ [conversationId]: { stageId: item.stageId, itemId: item.id, files: check.files, preview: check.preview, restoreFiles: false } })
}
