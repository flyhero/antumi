import type { Conversation } from '@antumi/protocol'

const KNOWN_CONVERSATIONS = 256

export type ConversationProjectsDeps = {
  // Throws when there is none.
  get(id: string): Conversation
  // The user's project it works in, as its repository's main checkout (AgentMemoryService.projectOf).
  resolve(conversation: Conversation): Promise<string | null>
}

// Which of the user's projects each conversation works in, asked of git once and kept while its
// folders stay the same: whoever asks does so on every message.
export class ConversationProjects {
  private readonly known = new Map<string, { folders: string; project: Promise<string | null> }>()

  constructor(private readonly deps: ConversationProjectsDeps) {}

  // Null where it works in none, is gone, or git cannot say.
  async of(id: string): Promise<string | null> {
    try {
      const conversation = this.deps.get(id)
      const folders = JSON.stringify([conversation.managedWorkspace, conversation.projectPaths, conversation.referencePaths])
      const earlier = this.known.get(id)
      if (earlier?.folders === folders) return await earlier.project
      const project = this.deps.resolve(conversation).catch(() => null)
      this.known.set(id, { folders, project })
      if (this.known.size > KNOWN_CONVERSATIONS) this.known.delete(this.known.keys().next().value!)
      return await project
    } catch { return null }
  }
}
