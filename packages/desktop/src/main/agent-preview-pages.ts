import { randomUUID } from 'node:crypto'
import type { AgentPreviewRef } from '@antumi/protocol'
import type { HostKey } from '../shared/backend-location'
import { AGENT_PREVIEW_SCHEME } from '../shared/agent-preview'

// host: whose conversation it is, and so whose core reads the page's files.
type AgentPreview = AgentPreviewRef & { host: HostKey }

// A distinct origin lets each sandbox load only assets checked against its own conversation.
export class AgentPreviewPages {
  private readonly pages = new Map<string, AgentPreview & { owner: number }>()

  create(owner: number, host: HostKey, reference: AgentPreviewRef): string {
    const id = randomUUID()
    this.pages.set(id, { ...reference, host, owner })
    return id
  }

  remove(owner: number, id?: string): void {
    if (id !== undefined) {
      if (this.pages.get(id)?.owner === owner) this.pages.delete(id)
      return
    }
    for (const [key, page] of this.pages) if (page.owner === owner) this.pages.delete(key)
  }

  async serve(request: Request, read: (page: AgentPreview, resource: string, origin: string) => Promise<Response>): Promise<Response> {
    try {
      const url = new URL(request.url)
      const page = this.pages.get(url.hostname)
      if (page && request.method === 'GET' && !url.port && !url.username && !url.password) {
        const response = await read(page, decodeURIComponent(url.pathname), `${AGENT_PREVIEW_SCHEME}://${url.hostname}`)
        if (this.pages.get(url.hostname) === page) return response
      }
    } catch {
      // Unreadable, expired, or outside the conversation.
    }
    return new Response('not found', { status: 404 })
  }
}
