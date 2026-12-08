import { checkCancel, checkMove, checkRedo, checkReopen, checkSubmit, checkTaskHandoff, type ChatTurnActivity, type StartBlocker, type Task } from '@antumi/protocol'

// What a task's page offers now, by protocol's rules rather than a state machine of the phone's
// own: the board, the quick actions and the page all show the same set.

export type TaskActionKey = 'start' | 'open' | 'submit' | 'accept' | 'handoff' | 'redo' | 'reopen' | 'cancel' | 'delete'

export function taskActionKeys(facts: { task: Task; dependencies: readonly Task[]; turn: ChatTurnActivity | null; redoneAs: Task | null; startBlocker: StartBlocker | null }): TaskActionKey[] {
  const { task, dependencies, turn, redoneAs, startBlocker } = facts
  const keys: TaskActionKey[] = []
  if (task.status === 'pending' && startBlocker === null) keys.push('start')
  if (task.conversationId || task.sourceInvestigationConversationId) keys.push('open')
  if (checkSubmit(task, turn) === null) keys.push('submit')
  if (checkMove(task, 'done') === null) keys.push('accept')
  // A task given to a saved agent or a team keeps it; another agent would not be who it runs as.
  if (!task.squadId && !task.profileId && checkTaskHandoff(task, dependencies, turn) === null) keys.push('handoff')
  if (checkRedo(task) === null) keys.push('redo')
  if (checkReopen(task, redoneAs) === null) keys.push('reopen')
  if (checkCancel(task) === null) keys.push('cancel')
  keys.push('delete')
  return keys
}
