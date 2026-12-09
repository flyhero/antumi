import { DELEGATION_MODES, checkCallerMode, type Conversation, type DelegationTarget } from '@antumi/protocol'

export function writableProjects(conversation: Pick<Conversation, 'projectPaths' | 'referencePaths'>): string[] {
  return conversation.projectPaths.filter((path) => !conversation.referencePaths?.includes(path))
}

export function targetCanReceiveTask(target: Pick<DelegationTarget, 'capability'>): boolean {
  // A direct call (null) can be asked to develop. A saved reader cannot.
  return target.capability !== 'readOnly'
}

// Which projects a task may use: one the computer could not answer for counts as Git, as the new
// conversation page treats it; only a definite no drops it.
export function gitProjectPaths(paths: readonly string[], answers: readonly (boolean | null)[]): string[] {
  return paths.filter((_path, index) => answers[index] !== false)
}

export function extraModes(mode: string | null | undefined) {
  // Core knows if the conversation can actually bypass; a client cannot grant it that permission.
  return DELEGATION_MODES.filter((each) => checkCallerMode(each, mode, mode === 'bypass') === null)
}

// Keep the same ref when resending the same request from this form after an uncertain reply.
// A deliberate change is a different dispatch; switching tabs and back is not.
export function retryableDispatch(newRef: () => string) {
  const refs = new Map<string, string>()
  return <T extends object>(kind: string, input: T): T & { ref: string } => {
    const key = JSON.stringify([kind, input])
    const ref = refs.get(key) ?? newRef()
    refs.set(key, ref)
    return { ...input, ref }
  }
}
