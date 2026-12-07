import { agentDescriptor, helperAllowsMode, isHelper, readOnlyManaged, type Conversation } from '@antumi/protocol'

// What a conversation's options let the user change now: what a task or team settles is not the
// user's, and a turn in progress takes a new model and effort only once it ends.
export type OptionLocks = {
  permissionMode: boolean
  model: boolean
  note: 'optionsManaged' | 'optionsUpdating' | 'optionsAfterTurn' | null
}

export function optionLocks(conversation: Conversation, live: boolean, switching: boolean): OptionLocks {
  const managed = Boolean(conversation.squadRunId || conversation.parentConversationId || readOnlyManaged(conversation))
  const idle = !live || conversation.chat?.turn === 'idle' || Boolean(conversation.chat?.betweenTurns)
  const busy = managed || switching || Boolean(conversation.starting)
  return {
    permissionMode: busy || (!idle && !agentDescriptor(conversation.agent).capabilities.optionsWhileBusy),
    model: busy || !idle,
    note: managed ? 'optionsManaged' : switching || conversation.starting ? 'optionsUpdating' : !idle ? 'optionsAfterTurn' : null
  }
}

// A helper does small things rather than plan one.
export function offeredPermissionModes(conversation: Pick<Conversation, 'helperOf'>, modes: readonly string[]): string[] {
  return modes.filter((mode) => !isHelper(conversation) || helperAllowsMode(mode))
}
