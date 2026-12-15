import type { AgentKind, RpcParsedParams, RpcResult } from '@antumi/protocol'
import { Rejection } from '../rejection'
import type { ProjectWikiService } from './wiki-service'

type WikiRpcMethod =
  | 'wiki.settings'
  | 'wiki.availableAgents'
  | 'wiki.updateSettings'
  | 'wiki.listProjects'
  | 'wiki.setProject'
  | 'wiki.scope'
  | 'wiki.index'
  | 'wiki.readPage'
  | 'wiki.savePageManual'
  | 'wiki.note'
  | 'wiki.propose'
  | 'wiki.listDrafts'
  | 'wiki.acceptDraft'
  | 'wiki.rejectDraft'
  | 'wiki.refresh'
  | 'wiki.captureConversation'
  | 'wiki.lint'
  | 'wiki.stats'
  | 'wiki.jobState'
  | 'wiki.export'
  | 'wiki.clearProject'
  | 'wiki.pendingQueue'
  | 'wiki.dismissPending'
  | 'wiki.revisions'
  | 'wiki.rollbackPage'
  | 'wiki.confirmPage'
  | 'wiki.archivePage'
  | 'wiki.setStorageDir'

export type WikiRpcHandlerMap = {
  [M in WikiRpcMethod]: (params: RpcParsedParams<M>) => Promise<RpcResult<M>> | RpcResult<M>
}

// Self-contained RPC handler factory so packages/core/src/rpc-handlers.ts only spreads one line.
export function wikiRpcHandlers(
  getService: () => ProjectWikiService | null,
  getConversation: (id: string) => Parameters<ProjectWikiService['scopeForConversation']>[0],
  availableAgents: () => AgentKind[] = () => []
): WikiRpcHandlerMap {
  const service = (): ProjectWikiService => {
    const s = getService()
    if (!s) throw new Rejection('wiki-unavailable', '项目 Wiki 服务未初始化')
    return s
  }
  return {
    'wiki.settings': () => service().globalSettings(),
    'wiki.availableAgents': () => availableAgents(),
    'wiki.updateSettings': (params) => service().updateGlobalSettings(params),
    'wiki.listProjects': () => service().listProjects(),
    'wiki.setProject': (params) => service().setProject(params),
    'wiki.scope': ({ conversationId }) => {
      const s = getService()
      if (!s || !s.isEnabled()) return { access: 'none', repoKey: null, projectPath: null, populatedPages: 0 }
      return s.scopeForConversation(getConversation(conversationId))
    },
    'wiki.index': (params) => service().index(params),
    'wiki.readPage': (params) => service().readPage(params),
    'wiki.savePageManual': (params) => service().savePageManual(params),
    'wiki.note': (params) => service().recordNote(params),
    'wiki.propose': (params) => service().proposeFromConversation(params),
    'wiki.listDrafts': (params) => service().listDrafts(params),
    'wiki.acceptDraft': (params) => service().acceptDraft(params),
    'wiki.rejectDraft': ({ draftId }) => {
      service().rejectDraft(draftId)
      return { ok: true as const }
    },
    'wiki.refresh': (params) => service().refresh(params),
    'wiki.captureConversation': (params) => service().captureConversation(params),
    'wiki.lint': ({ projectPath }) => service().lint(projectPath),
    'wiki.stats': ({ projectPath }) => service().stats(projectPath),
    'wiki.jobState': ({ projectPath }) => service().jobState(projectPath),
    'wiki.export': ({ projectPath, destinationDir }) => service().exportProject(projectPath, destinationDir),
    'wiki.clearProject': async ({ projectPath }) => {
      await service().clearProject(projectPath)
      return { ok: true as const }
    },
    'wiki.pendingQueue': ({ projectPath }) => service().pendingQueue(projectPath),
    'wiki.dismissPending': async (params) => {
      await service().dismissPending(params)
      return { ok: true as const }
    },
    'wiki.revisions': ({ projectPath, pageId }) => service().revisions(projectPath, pageId),
    'wiki.rollbackPage': (params) => service().rollbackPage(params),
    'wiki.confirmPage': async ({ projectPath, pageId }) => {
      await service().confirmPageRevision(projectPath, pageId)
      return { ok: true as const }
    },
    'wiki.archivePage': async ({ projectPath, pageId }) => {
      await service().archivePage(projectPath, pageId)
      return { ok: true as const }
    },
    'wiki.setStorageDir': ({ dir, migrate }) => service().setStorageDir(dir, migrate ?? true)
  }
}
