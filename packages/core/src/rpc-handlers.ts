import type { WebhookNotices } from './webhook-notices'
import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { AgentProxyService } from './agent-proxy'
import { CcSwitchImport } from './cc-switch-import'
import type { SquadCallService } from './squad-call-service'
import type { TaskCallService } from './task-call-service'
import { homedir } from 'node:os'
import type { AgentProfileService } from './agent-profile-service'
import { agentWork } from './agent-work'
import type { AgentMemoryService } from './agent-memory-service'
import { AgentMemoryReviews } from './agent-memory-review'
import type { AgentCliMaintenance } from './agent-cli-maintenance'
import { suggestForProject } from './project-config-suggest'
import { describeProjects } from './project-choices'
import { isGitCheckout, uncommitted } from './delegation-worktree'
import { checkRemoteDispatch } from './remote-work-executor'
import { deriveWorkPath, ensurePeerRepoReady, peerRepoReady, validateRepoDir, validateRepoUrl, validateWorkDir, validateWorkRoot } from './peer-project-clone'
import { antumiHome } from '@antumi/protocol/node'
import type { RemoteWorkExecutorService } from './remote-work-executor-service'
import { hostName } from './host-identity'
import { EMPTY_BASELINE, type SmallModelStore } from './small-model-store'
import { GitService } from './git-service'
import type { GitFavoriteStore } from './git-favorite-store'
import { holdsPullRequests, browserHostOf, codexSpritesheetFile, mobileAccounts, workspaceReadOnlyFor, isCodexPetResource, PET_PNG_READ, SourceDeliveryInfo, channelPlatform, DEFAULT_INSTANCE, taskCallOpen, type ChannelInput, type AgentProfileDeletionBlocker, type Conversation, agentDescriptor, agentSupportsReadOnly, canBindWechatAgent, isHome, checkExecutorProfile, isLocked, CORE_FEATURES, PROTOCOL_VERSION, RPC_MAX_FRAME_BYTES, type ChatPermissionMode, type PullRequestLink, type RpcParsedParams, type GitFacts, type RemoteWork, type RemoteWorkDispatch, type RemoteWorkError, type RemoteWorkResult, remoteWorkOpen, remoteWorkStateAllows, type SquadWork } from '@antumi/protocol'
import packageJson from '../package.json' with { type: 'json' }
import type { AgentRunStore } from './agent-run-store'
import type { ChatTurnStore } from './chat-turn-store'
import type { MilestoneStore } from './milestone-store'
import type { AttachmentStore } from './attachment-store'
import type { AttachmentUploads } from './attachment-uploads'
import type { BrowserService } from './browser-service'
import type { SessionHost } from './daemon-client'
import { findFiles, searchFiles } from './file-search'
import { projectIcon } from './project-icon'
import { ConversationFiles, fileScope } from './conversation-files'
import { codexPreviewRoot, readCodexVisualization } from './agents/codex/codex-visualizations'
import { ConversationPreviews } from './conversation-previews'
import { MobilePreviews } from './mobile-previews'
import type { ProjectRegistry } from './project-registry'
import type { PeerProjectStore } from './peer-projects'
import { Rejection } from './rejection'
import { readNativeCheckinStatus } from './native-checkin'
import { sendSourceRunMessage } from './source-run-reconcile'
import { localSkillFolders } from './local-skills'
import type { PluginService } from './plugin-service'
import type { PetLibrary } from './pet-library'
import type { SourceWriteback } from './source-writeback'
import { condensedReport, condensePrompt } from './source-report-prompt'
import type { SourceUpdates } from './source-updates'
import type { SourceService } from './source-service'
import type { Connection, RpcHandlers } from './rpc-server'
import type { Environment, RpcMethod } from '@antumi/protocol'
import { holdToChannelTools, ownsChannelTools, readsAgent, readsTask } from './rpc-server'
import { fitMobileChatPage } from './mobile-chat-page'
import { conversationOwnsProcess } from './agent-process-check'
import type { TaskService } from './task-service'
import type { UsageLimitResumes } from './usage-limit-resume'
import { readableUsage, type UsageService } from './usage-service'
import type { ConversationService } from './conversation-service'
import type { TerminalCommandStore } from './terminal-commands'
import type { BookmarkStore } from './bookmarks'
import type { BrowserHistoryStore } from './browser-history'
import type { BrowserSiteStore } from './browser-sites'
import type { ChatAnswer } from './chat-driver'
import type { WechatRemoteService } from './wechat-remote'
import type { MobileService } from './mobile-service'
import type { DeviceService } from './devices/device-service'
import type { WebAccessService } from './web-access-service'
import type { ChannelService } from './channel-service'
import type { ChatCommandStore } from './chat-commands'
import type { CodingRuleService } from './coding-rule-service'
import type { ConfigTransferService } from './config-transfer'
import type { PeerService } from './peer-service'
import { installPeerKey, nodePeerKeyHost } from './peer-key-install'
import { peerChannelTransient } from './peer-channel-hub'
import type { PeerConnectionGuard } from './peer-connection-guard'
import { remoteWorkFailureOf, type RemoteWorkService } from './remote-work-service'
import type { RemoteWorkSettingsStore } from './remote-work-settings'
import type { RemoteWorkWaitService } from './remote-work-wait-service'
import { DEFAULT_APPROVAL_WAIT_MS, DEFAULT_QUEUE_TIMEOUT_MS, DEFAULT_UNREACHABLE_TOLERANCE_MS, PEER_RATE_LIMIT, type RemoteWaitAnswer, type RemoteWaitKind, type RemoteWaitUpdate, type RemoteWorkWait } from '@antumi/protocol'
import type { TeamSyncService } from './team-sync-service'
import type { TerminalService } from './terminal-service'
import type { ProjectConfigStore } from './project-config'
import type { WorktreeService } from './worktree-service'
import { BackendAutostartService } from './backend-autostart'
import type { ComputerAwakeService } from './computer-awake-service'
import type { ChatSettingsStore } from './chat-settings'
import type { EnvironmentService } from './environment-check'
import type { ScheduleService } from './schedule-service'
import { routineSummary, type RoutineService } from './routine-service'
import type { SquadService } from './squad-service'
import { taskUserActs } from './task-user-acts'
import type { TodoStore } from './todo-store'
import type { DiscussionService } from './discussion-service'
import type { DiscussionPresetService } from './discussion-preset-service'
import { AgentTerminals } from './agent-terminals'
import { AgentCliInstaller } from './agent-cli-installation'
import { dashboardSince, summarizeDashboard } from './dashboard-stats'
import { PortService } from './port-service'
import type { WireLog } from './wire-log'
import { cleanSlug, slugPrompt } from './branch-slug'
import { cleanCommitMessage, commitContext, commitMessagePrompt } from './commit-message'
import { accountQuickDeps, QuickRequests } from './quick-request'
import { chatItemsFor } from './plugin-chat-cards'
import { MessageAdditions, withAsked } from './message-additions'
import { withPromptAddition, type PromptAddition } from './plugin-prompt-context'
import { pluginFeatureReady, pluginRpcHandlers, type PluginRpcParts } from './plugin-rpc-handlers'
import { TranslationService } from './translation-service'
import { FormatSuggestions } from './discussion-format-suggestion'
import { AgentDrafts } from './agent-profile-draft'
import { PromptEnhancer } from './prompt-enhancer'
import { fetchAgentMarkdown } from './agent-markdown-url'
import { listAgentMarkdown } from './agent-markdown-folder'
import { DanmakuService } from './danmaku-service'
import { DanmakuRoutes } from './danmaku-route'
import type { DanmakuCorpusStore } from './danmaku-corpus'
import { inspectKnowledgeFolder, readObsidianVaults } from './obsidian-vaults'
import type { SkillsLibrary } from './skills-library'
import { searchSkills } from './skills-search'
import { learnedSkillPrompt } from './learned-skill'
import type { McpServerStore } from './mcp-servers'
import { modelProvidersFor, type ModelProviderStore } from './model-providers'
import type { AgentAccountStore } from './agent-accounts'
import type { SessionImports } from './session-imports'
import { WorkbenchImports } from './workbench-imports'
import type { UsageAnalytics } from './usage-analytics'
import type { UsageAutomation } from './usage-automation'
import type { ProjectStar } from './project-star'
import { GitHubClient } from './github-client'
import { GitLabClient } from './gitlab-client'
import { CnbClient } from './cnb-client'
import { eligibilityFor, hostsRead, linkFor, linksFor } from './pull-request-readers'
import { AgentPullRequests } from './agent-pull-requests'
import { pullRequestChat } from './pull-request-chat'
import { PullRequestWatcher } from './pull-request-watcher'
import { parsePullRequestDraft, pullRequestPrompt } from './pull-request-draft'
import { PullRequestService } from './pull-request-service'
import type { PullRequestStore } from './pull-request-store'
import { SWEEP_GRACE_MS, type AttachmentSweeper } from './attachment-sweep'
import { stopTurn } from './turn-stop'
import { drawImage, imageModels } from './agents/workbuddy/workbuddy-images'
import { workbuddyDrawing } from './agents/workbuddy/workbuddy-drawing'
import { workbuddyFilming } from './agents/workbuddy/workbuddy-filming'
import type { WorkbuddyPlugins } from './agents/workbuddy/workbuddy-plugins'
import { startVideo, videoModels, videoStatus } from './agents/workbuddy/workbuddy-video'
import { downloadVideo } from './agents/workbuddy/workbuddy-download'
import { EXECUTOR_UNFIT } from './source-hub'

const OK = { ok: true } as const

// Hands a cross-host member's work to the node it runs on (feature federated-squads, PRD §7). The
// caller (main.ts) dials the peer channel, sends remoteWorks.dispatch and records the RemoteWork;
// a refusal (channel down, peer unpaired) rejects so the leader sees it instead of a local queue.
export type RemoteWorkForwarder = (peerId: string, fields: RemoteWorkDispatch) => Promise<RemoteWork>

// The FR-04/FR-06 wiring that main.ts attaches: persisted waits, configurable timeouts, and the
// channel pushes that carry a wait's state and a forwarded question's answer across a pairing.
export type CrossHostWaitHooks = {
  waits?: RemoteWorkWaitService
  settings?: RemoteWorkSettingsStore
  waitPusher?: (workId: string, state: RemoteWaitUpdate['state'], wait?: RemoteWorkWait) => Promise<void>
  questionAnswerPusher?: (peerId: string, answer: RemoteWaitAnswer) => Promise<void>
  promptAnswer?: (workId: string, answer: { kind: RemoteWaitKind; decision: 'allow' | 'deny'; message?: string }) => Promise<void>
  onWaitUpdate?: (update: RemoteWaitUpdate, connection: Connection) => void | Promise<void>
  onQuestionAnswer?: (answer: RemoteWaitAnswer, connection: Connection) => void | Promise<void>
}

// Maps the cross-host record the forwarder produced onto the SquadWork shape squads.dispatch answers
// with, so the RPC contract (and the leader's agent tool) stays unchanged: the durable record lives in
// RemoteWorkStore, the leader only needs the acknowledgement. RemoteWorkState is a superset of the
// SquadWork state enum: unreachable maps to queued (the executor has not taken it yet) and
// delivered/autoConfirmed — both cross-host-only endings — map to completed, whose delivered flag
// (false or true) carries the real outcome, so no invented value rides along.
function remoteWorkAsSquadWork(work: RemoteWork): SquadWork {
  const state = work.state === 'unreachable' ? 'queued' : (work.state === 'delivered' || work.state === 'autoConfirmed') ? 'completed' : work.state
  return {
    id: work.id, memberId: work.memberId, conversationId: null, instruction: work.instruction,
    capability: work.capability, state, result: work.result, error: work.error ? work.error.reason : null,
    delivered: work.delivered, retryOf: work.retryOf ?? undefined, createdAt: work.createdAt, updatedAt: work.updatedAt
  }
}

export function createRpcHandlers(
  service: TaskService,
  conversations: ConversationService,
  projects: ProjectRegistry,
  gitFavorites: GitFavoriteStore,
  sessions: SessionHost,
  usage: UsageService,
  sources: SourceService,
  attachments: { store: AttachmentStore; uploads: AttachmentUploads; sweeper?: AttachmentSweeper },
  terminals: TerminalService,
  worktrees: WorktreeService,
  browser: BrowserService,
  awake: ComputerAwakeService,
  terminalCommands: TerminalCommandStore,
  limits: UsageLimitResumes,
  runs: AgentRunStore,
  turns: ChatTurnStore,
  chatSettings: ChatSettingsStore,
  environment: EnvironmentService,
  schedules: ScheduleService,
  chatCommands: ChatCommandStore,
  routines: RoutineService,
  discussions: DiscussionService,
  wire: WireLog,
  gitChanged: () => void = () => {},
  squads?: SquadService,
  todos?: TodoStore,
  plugins?: PluginService,
  skills?: SkillsLibrary,
  mcpServers?: McpServerStore,
  smallModels?: SmallModelStore,
  projectConfigs?: ProjectConfigStore,
  modelProviders?: ModelProviderStore,
  sessionImports?: SessionImports,
  accounts?: AgentAccountStore,
  cliMaintenance?: AgentCliMaintenance,
  analytics?: UsageAnalytics,
  automation?: UsageAutomation,
  pets?: PetLibrary,
  projectStar?: ProjectStar,
  profiles?: AgentProfileService,
  bookmarks?: BookmarkStore,
  browserHistory?: BrowserHistoryStore,
  sourceUpdates?: SourceUpdates,
  pullRequestStore?: { store: PullRequestStore; changed: (taskId: string, links: PullRequestLink[]) => void; ready?: (service: PullRequestService, watcher: PullRequestWatcher) => void; followed?: (conversationId: string, taskId: string | null) => boolean },
  browserSites?: BrowserSiteStore,
  mobile?: MobileService,
  channels?: ChannelService,
  squadCalls?: SquadCallService,
  writeback?: SourceWriteback,
  agentProxy?: AgentProxyService,
  wechat?: WechatRemoteService,
  memories?: AgentMemoryService,
  danmakuCorpus?: DanmakuCorpusStore,
  workbuddyPlugins?: WorkbuddyPlugins,
  discussionPresets?: DiscussionPresetService,
  taskCalls?: TaskCallService,
  codingRules?: CodingRuleService,
  configTransfer?: ConfigTransferService,
  // Cross-host teams (feature federated-squads): the pairing records, the cross-host works and the
  // synced team copies, each with its audit trail. Absent, the feature is not announced and its
  // methods refuse.
  peers?: PeerService,
  remoteWorks?: RemoteWorkService,
  teamSync?: TeamSyncService,
  // The running plugin system's origins, badges, page events and prompt context.
  pluginParts?: PluginRpcParts,
  webhooks?: WebhookNotices,
  // Cross-host dispatch (feature federated-squads, PRD §7): hands a member bound to another node's
  // work to that node and records it as a RemoteWork. Absent, a remote member's dispatch falls back
  // to the local queue (a node without a channel hub must not lose the work).
  forward?: RemoteWorkForwarder,
  // The gate every cross-host call passes before its handler runs (feature federated-squads,
  // FR-07/FR-10): the per-minute ceiling, the replay check and the node-id check bite on the wire,
  // and every refusal rides into the audit trail. Absent, cross-host calls behave as before.
  peerGuard?: PeerConnectionGuard,
  // The executor this node runs cross-host works with (feature federated-squads, FR-03): after a
  // dispatch passes its checks, the handler builds the work's session of its own here. Absent, the
  // dispatch is recorded and left to the node's own executor, as before this mount existed.
  remoteExecutor?: RemoteWorkExecutorService,
  // The leader's word back into a settled work's session, by the peer channel (feature
  // federated-squads, FR-05): the initiator side dials the channel to the work's node and sends
  // remoteWorks.sendBack; the executor side resumes the session the work rides on. Absent, a
  // settled work's word rides on the local state alone and the session does not go on.
  sendBackPusher?: (peerId: string, workId: string, text: string) => Promise<void>,
  // The owner's decision on an open pairing request (design-T9b §3.3): core pushes this to the
  // bridge on this node's machine over the loopback link, once the owner has confirmed or refused.
  // The bridge holds the request open until then. Absent, the decision rides on the local record
  // alone and the bridge never hears of it (the other side times out, as before the mount).
  pairPusher?: (requestId: string, kind: 'confirm' | 'refuse') => void,
  // The executor's human refusing this dispatch or stopping this node's session (FR-06/HC-04):
  // stops the local session and carries the settled result back to the initiator.
  refuseRemoteWork?: (work: RemoteWork, reason: 'refused' | 'cancelled') => Promise<void>,
  // Called on the initiator when a paired executor pushes a settled result back (FR-05/HC-01):
  // triggers the one-shot, read-only git fetch of the work's branch without blocking the result.
  onRemoteResult?: (work: RemoteWork, result: RemoteWorkResult) => void,
  // The initiator's cancel reaching the executor's session over the peer channel (FR-06): a local
  // cancel alone would leave the remote agent running after the leader stopped waiting for it.
  cancelPusher?: (peerId: string, workId: string) => Promise<void>,
  waitHooks?: CrossHostWaitHooks,
  // Called before a pairing is revoked (FR-09/MC-04): clears synced team copies on both sides so
  // revoking trust leaves no read-only copies or pending pushes behind.
  onPeerRemoved?: (peerId: string, nodeId: string | null) => Promise<void>,
  // FR-09/D7: owner edits to role/SOP on their own node ride back to the initiator regardless of
  // the allow-remote-edit switch.
  onOwnerProfileSaved?: (profile: ReturnType<AgentProfileService['save']>) => void,
  onOwnerRoleSync?: (fields: { squadId: string; memberId: string; role: string }, peerId: string) => void,
  // FR-03/HC-02: read the project paths a paired node declares via `projects.list`.
  peerProjects?: (peerId: string) => Promise<string[]>,
  // FR-03: read the agent CLIs a paired node runs, via its `system.environment`.
  peerEnvironment?: (peerId: string) => Promise<Environment>,
  // FR-09/D7: a per-member remote-edit switch changed, so the initiator re-pushes affected teams.
  onRemoteEditChanged?: (memberId: string) => void,
  // FR-01: start (or retry) a pairing over the peer channel; the handshake waits for the far
  // node's owner to confirm or refuse.
  peerConnect?: (peerId: string) => Promise<void>,
  web?: WebAccessService,
  // The operator's explicit project declarations for cross-host work (FR-03/HC-02), unioned with
  // recently used projects for `projects.list` and dispatch path validation.
  peerProjectStore?: PeerProjectStore,
  // Overrides the local git clone used to bring a Git-backed declaration up to date (tests).
  peerRepoClone?: (repo: { repoUrl: string; path: string }) => Promise<void>,
  autostart = new BackendAutostartService(),
  hostId?: string,
  devices?: DeviceService,
  milestones?: MilestoneStore
): RpcHandlers {
  const savingChannels = new Set<ChannelInput>()
  // FR-03/HC-02: the paths this node declares to paired nodes and accepts on dispatch. Only real
  // Git checkouts are inferred from recent projects; explicit declarations (including Git-backed
  // ones not cloned yet) are always declared so they can be chosen before the first clone.
  const prepareDeclared = async (repo: { repoUrl: string; path: string }): Promise<void> => {
    if (peerRepoReady(repo.path)) return
    if (peerRepoClone) await peerRepoClone(repo)
    else await ensurePeerRepoReady(repo, antumiHome())
  }
  const declaredProjects = async (): Promise<string[]> => {
    const recent: string[] = []
    for (const item of projects.recent()) {
      if (existsSync(item) && await isGitCheckout(item)) recent.push(item)
    }
    return peerProjectStore ? peerProjectStore.declared(recent) : recent
  }
  // 方案 A (FR-03/HC-02): the initiator names a Git URL and a relative repo name; this node
  // derives the path under its pre-authorized root, clones it, and declares the path back via
  // `projects.list`. A local file:// source is never accepted from across the wire.
  const prepareFromInitiator = async (fields: { repoUrl?: string; repoDir?: string }): Promise<string> => {
    const config = peerProjectStore?.workRootConfig()
    if (!config?.workRoot) throw new Rejection('work-root-missing', '本节点未配置跨机工作目录根')
    if (!fields.repoUrl) throw new Rejection('invalid-repo-url', 'Git 仓库地址无效')
    const url = validateRepoUrl(fields.repoUrl)
    if (/^file:\/\//i.test(url)) throw new Rejection('invalid-repo-url', 'Git 仓库地址无效')
    if (!peerProjectStore?.urlAllowed(url)) throw new Rejection('repo-url-not-allowed', 'Git 仓库地址不在允许列表中')
    const target = deriveWorkPath(config.workRoot, validateRepoDir(fields.repoDir, url))
    const existing = peerProjectStore.repoFor(target)
    if (existing && existing.repoUrl !== url) throw new Rejection('repo-url-conflict', '仓库地址与已声明目录不一致')
    await prepareDeclared({ repoUrl: url, path: target })
    await peerProjectStore.addRepo({ repoUrl: url, path: target })
    return target
  }
  const pluginOrigins = pluginParts?.origins
  const memory = pluginParts?.memory
  const additions = pluginParts?.additions ?? new MessageAdditions()
  const profileDeletionDependencies = (id: string) => (related: readonly Conversation[]): AgentProfileDeletionBlocker[] => {
    const blockers: AgentProfileDeletionBlocker[] = []
    const tasks = service.list()
    const taskNames = new Map(tasks.map((task) => [task.id, task.title]))
    for (const task of tasks) {
      if (task.profileId === id && task.status !== 'done' && task.status !== 'abandoned') blockers.push({ kind: 'task', name: task.title })
    }
    for (const team of squads?.list() ?? []) {
      if (team.members.some((member) => member.profileId === id)) blockers.push({ kind: 'team', name: team.name })
    }
    for (const run of squads?.activeRuns() ?? []) {
      if (run.squad.members.some((member) => member.profileId === id)) blockers.push({ kind: 'task', name: taskNames.get(run.taskId) ?? run.squad.name })
    }
    for (const conversation of related) {
      for (const call of taskCalls?.list(conversation.id) ?? []) {
        if (taskCallOpen(call)) blockers.push({ kind: 'delegation', name: call.title })
      }
    }
    const parents = new Set(related.map((conversation) => conversation.id))
    for (const call of squadCalls?.openCallsUsingProfile(id, parents) ?? []) {
      blockers.push({ kind: 'delegation', name: taskNames.get(call.taskId) ?? call.squad.name })
    }
    for (const routine of routines.list()) {
      if (routine.target.kind === 'profile' && routine.target.profileId === id) blockers.push({ kind: 'routine', name: routine.title })
    }
    const sourceConfigs = sources.automatic?.configurationsUsingProfile(id) ?? []
    if (sourceConfigs.length) {
      const names = new Map(sources.list().map((source) => [source.provider, source.name]))
      for (const { provider, instance } of sourceConfigs) {
        const name = names.get(provider) ?? provider
        blockers.push({ kind: 'source', name: instance === DEFAULT_INSTANCE ? name : `${name} · ${instance}` })
      }
    }
    for (const preset of discussionPresets?.list() ?? []) {
      if (preset.members.some((member) => member.profileId === id)) blockers.push({ kind: 'discussionPreset', name: preset.name })
    }
    for (const channel of channels?.list() ?? []) {
      if (channel.profileId === id || channel.taskProfileId === id) {
        const platform = channelPlatform(channel.platform).label
        blockers.push({ kind: 'channel', name: channel.tenantName ? `${platform} · ${channel.tenantName}` : platform })
      }
    }
    for (const channel of savingChannels) {
      if (channel.profileId === id || channel.taskProfileId === id) blockers.push({ kind: 'channel', name: channelPlatform(channel.platform).label })
    }
    return blockers
  }
  const writer = (): SourceWriteback => {
    if (!writeback) throw new Rejection('source-writeback-unavailable')
    return writeback
  }
  const webhookService = (): WebhookNotices => {
    if (!webhooks) throw new Rejection('webhook-unavailable')
    return webhooks
  }
  const mobileService = (): MobileService => {
    if (!mobile) throw new Rejection('mobile-unavailable')
    return mobile
  }
  const webService = (): WebAccessService => {
    if (!web) throw new Rejection('web-unavailable')
    return web
  }
  const deviceService = (): DeviceService => {
    if (!devices) throw new Rejection('devices-unavailable')
    return devices
  }
  const wechatService = (): WechatRemoteService => {
    if (!wechat) throw new Rejection('wechat-unavailable')
    return wechat
  }
  const hello = () => ({ protocolVersion: PROTOCOL_VERSION, serverVersion: packageJson.version, home: { path: homedir(), windows: process.platform === 'win32' }, worktreesDefault: worktrees.defaultRoot(), maxFrameBytes: RPC_MAX_FRAME_BYTES, hostId, hostName: hostName(), features: CORE_FEATURES.filter((feature) => (feature !== 'agent-proxy' || Boolean(agentProxy)) && (!['web-access', 'web-scan-sign-in'].includes(feature) || Boolean(web)) && (feature !== 'devices' || Boolean(devices)) && (feature !== 'milestones' || Boolean(milestones)) && (!['agent-profiles', 'agent-delegation-fast', 'mobile-agent-calls', 'agent-groups', 'agent-profile-deletion', 'agent-profile-active-deletion', 'agent-permissions', 'routine-profiles', 'agent-home', 'task-profiles', 'agent-work', 'source-profiles', 'agent-call-questions', 'agent-work-tools', 'agent-coordinator', 'agent-mobile', 'caller-permission-mode', 'read-only-by-instruction', 'agent-avatar', 'agent-profile-draft', 'agent-profile-markdown-url', 'agent-profile-markdown-folder'].includes(feature) || Boolean(profiles)) && (!['agent-memory', 'agent-memory-review', 'agent-memory-history', 'agent-memory-pending'].includes(feature) || Boolean(memories)) && (feature !== 'project-star' || Boolean(projectStar)) && (feature !== 'bookmarks' || Boolean(bookmarks)) && (feature !== 'browser-history' || Boolean(browserHistory)) && (feature !== 'browser-sites' || Boolean(browserSites)) && (!['pets', 'pets-ecosystem', 'pets-community-thumbnails'].includes(feature) || Boolean(pets)) && (!['squads', 'source-squads', 'squad-permission-mode', 'squad-member-modes', 'squad-member-mode-switch', 'squad-member-model-switch'].includes(feature) || Boolean(squads)) && (!['squad-calls', 'squad-call-projects'].includes(feature) || Boolean(squadCalls)) && (feature !== 'task-calls' || Boolean(taskCalls && profiles)) && pluginFeatureReady(feature, plugins, pluginParts) && (!['skills-library', 'skills-search', 'skills-activation', 'skills-import-folder', 'skills-learned'].includes(feature) || Boolean(skills)) && (feature !== 'mcp-servers' || Boolean(mcpServers)) && (feature !== 'small-model-stats' || Boolean(smallModels)) && (!['model-providers', 'model-provider-models', 'model-provider-gemini', 'new-api-quota-refresh', 'cc-switch-import'].includes(feature) || Boolean(modelProviders)) && (feature !== 'agent-accounts' || Boolean(accounts)) && (!['pull-requests', 'pull-requests-gitlab', 'pull-requests-cnb', 'pull-request-conversations', 'pull-request-watch'].includes(feature) || Boolean(pullRequests)) && (!['mobile', 'mobile-project-folders', 'mobile-draft-completions'].includes(feature) || Boolean(mobile)) && (feature !== 'mobile-push-harmony' || Boolean(mobile?.pushesToHarmony())) && (feature !== 'webhook-notices' || Boolean(webhooks)) && (feature !== 'wechat-remote' || Boolean(wechat)) && (feature !== 'wechat-agents' || Boolean(wechat && profiles)) && (!['channels', 'channel-readiness', 'channel-tasks', 'channel-task-reports', 'channel-task-cards', 'channel-platform-tools'].includes(feature) || Boolean(channels)) && (feature !== 'channel-task-profile' || Boolean(channels && profiles)) && (feature !== 'attachment-sweep' || Boolean(attachments.sweeper)) && (feature !== 'discussion-presets' || Boolean(discussionPresets)) && (feature !== 'coding-rules' || Boolean(codingRules)) && (feature !== 'config-transfer' || Boolean(configTransfer)) && (feature !== 'federated-squads' || Boolean(peers && remoteWorks && teamSync)) && (!['source-writeback', 'source-writeback-lanes', 'source-writeback-per-type'].includes(feature) || Boolean(writeback))) })
  const presetService = (): DiscussionPresetService => {
    if (!discussionPresets) throw new Rejection('discussion-presets-unavailable')
    return discussionPresets
  }
  const codingRuleService = (): CodingRuleService => {
    if (!codingRules) throw new Rejection('coding-rules-unavailable')
    return codingRules
  }
  const transferService = (): ConfigTransferService => {
    if (!configTransfer) throw new Rejection('config-transfer-unavailable')
    return configTransfer
  }
  const peerService = (): PeerService => {
    if (!peers) throw new Rejection('peers-unavailable')
    return peers
  }
  const remoteWorkService = (): RemoteWorkService => {
    if (!remoteWorks) throw new Rejection('remote-works-unavailable')
    return remoteWorks
  }
  // The gate every cross-host call passes before its handler runs (feature federated-squads,
  // FR-07/FR-10): the per-minute ceiling, the replay check and the node-id check bite on the wire,
  // and every refusal rides into the audit trail. A call from a connection that is not a claimed
  // peer (local client, phone) never reaches the guard; without a guard wired the call passes.
  const guardPeerCall = (connection: Connection, method: RpcMethod, fields: { ref?: string; squadRunId?: string } = {}): void => {
    if (!peerGuard || !connection.peer) return
    // The guard's identity and replay checks read these from the call, so fill them from the
    // channel's claimed identity and the work store here — reading the node id back from the
    // pairing record would make the check tautological and its audit dead code.
    const taken = fields.ref !== undefined && fields.squadRunId !== undefined
      ? new Set((remoteWorks?.list() ?? []).map((work) => `${work.squadRunId}:${work.ref}`))
      : undefined
    peerGuard.check({
      peerId: connection.peer.peerId, method, direction: connection.peer.direction,
      identity: { nodeId: connection.peer.nodeId },
      ref: fields.ref, squadRunId: fields.squadRunId, taken
    })
  }
  // A paired node may only act on works that belong to its own pairing (FR-07/FR-10). Without this
  // check any paired node could settle, cancel or forge a wait on another peer's work by its id.
  const assertPeerWork = (connection: Connection, workId: string): void => {
    if (!connection.peer) return
    const work = remoteWorks?.list().find((item) => item.id === workId)
    if (!work || work.peerId !== connection.peer.peerId) throw new Rejection('not-allowed', '该工作不属于此节点')
  }
  const teamSyncService = (): TeamSyncService => {
    if (!teamSync) throw new Rejection('team-sync-unavailable')
    return teamSync
  }
  const channelService = (): ChannelService => {
    if (!channels) throw new Rejection('channels-unavailable')
    return channels
  }
  // A conversation locked down for a chat platform's asker is core's to speak in: the user reads
  // it, may stop or delete it, and changes nothing else of it from here.
  const notChannel = (id: string): void => {
    if (isLocked(conversations.get(id))) throw new Rejection('channel-managed', 'this conversation answers a chat platform; change it from its agent')
  }
  // New tasks on a phone are limited to recent projects.
  const requireRecentForPhone = (connection: Connection, paths: readonly string[]): void => {
    if (!connection.mobile) return
    const recent = new Set(projects.recent())
    if (!paths.every((each) => recent.has(each))) throw new Rejection('mobile-project-not-recent', 'pick a recent project')
  }
  const phoneProject = (folder: string, recent: readonly string[]) => recent.includes(folder) ? folder : mobileService().sharedProject(folder)
  const teamCalls = () => { if (!squadCalls) throw new Rejection('squad-calls-unavailable'); return squadCalls }
  const handedOutTasks = () => { if (!taskCalls) throw new Rejection('task-calls-unavailable'); return taskCalls }
  const profileService = () => {
    if (!profiles) throw new Rejection('profile-unavailable')
    return profiles
  }
  const memoryService = () => {
    if (!memories) throw new Rejection('agent-memory-unavailable')
    return memories
  }
  const bookmarkStore = (): BookmarkStore => {
    if (!bookmarks) throw new Rejection('bookmarks-unavailable')
    return bookmarks
  }
  const siteStore = (): BrowserSiteStore => {
    if (!browserSites) throw new Rejection('browser-sites-unavailable')
    return browserSites
  }
  const historyStore = (): BrowserHistoryStore => {
    if (!browserHistory) throw new Rejection('browser-history-unavailable')
    return browserHistory
  }
  const petLibrary = (): PetLibrary => {
    if (!pets) throw new Rejection('pets-unavailable')
    return pets
  }
  const maintenance = (): AgentCliMaintenance => {
    if (!cliMaintenance) throw new Rejection('agent-cli-maintenance-unavailable')
    return cliMaintenance
  }
  const git = new GitService(service, conversations, gitFavorites, gitChanged)
  const pullRequests = pullRequestStore ? new PullRequestService(service, git, pullRequestStore.store, new GitHubClient(sources), {
    gitlab: new GitLabClient(sources),
    cnb: new CnbClient(sources),
    changed: pullRequestStore.changed,
    conversation: (id) => conversations.find(id),
    chat: {
      turnOver: (id) => conversations.turnOver(id),
      resumeChat: (taskId) => service.resumeChat(taskId).then(() => {}),
      ready: (id) => conversations.continue(id).then(() => {}),
      send: (id, text, ref) => ref ? sendSourceRunMessage(conversations, id, text, ref) : conversations.send(id, text),
      putText: (id, text) => attachments.store.putText(id, Buffer.from(text, 'utf8'))
    },
    accepting: { enabled: () => chatSettings.current().pullRequestAutoAccept ?? false, accept: (taskId) => { service.move(taskId, 'done') } }
  }) : undefined
  const pullRequestWatcher = pullRequests && pullRequestStore ? new PullRequestWatcher(pullRequestStore.store, {
    owner: (id) => pullRequests.owner(id),
    fresh: (link, force) => pullRequests.fresh(link, force),
    accounts: (link) => pullRequests.accounts(link),
    failedChecks: (link, ids) => pullRequests.failedChecks(link, ids),
    pushesTo: (link, dir) => pullRequests.pushesTo(link, dir),
    same: (link) => pullRequests.same(link),
    changed: (owner) => pullRequests.watchChanged(owner),
    push: (target, branch) => git.execute(target, { kind: 'push', remote: 'origin', name: branch, from: branch }).then(() => {})
  }, pullRequestChat({ conversations, tasks: service, attachments: attachments.store, followed: pullRequestStore.followed ?? (() => false) })) : undefined
  if (pullRequests && pullRequestWatcher) {
    pullRequests.onSeen((link) => pullRequestWatcher.seen(link))
    pullRequestStore?.ready?.(pullRequests, pullRequestWatcher)
  }
  const requireWatcher = (): PullRequestWatcher => {
    if (!pullRequestWatcher) throw new Rejection('pull-requests-unavailable')
    return pullRequestWatcher
  }
  const requirePullRequests = (): PullRequestService => {
    if (!pullRequests) throw new Rejection('pull-requests-unavailable')
    return pullRequests
  }
  // An agent's own pull requests, asked about in the chat where the agent asks nothing for MCP tools.
  const agentPullRequests = pullRequests ? new AgentPullRequests(
    (id) => { const conversation = conversations.get(id); return { agent: conversation.agent, id: conversation.taskId ?? (holdsPullRequests(conversation) ? conversation.id : null), readOnly: conversation.workspaceReadOnly ?? false } },
    pullRequests,
    (id, title, detail) => conversations.askPullRequest(id, title, detail)
  ) : undefined
  const requireAgentPullRequests = (): AgentPullRequests => {
    if (!agentPullRequests) throw new Rejection('pull-requests-unavailable')
    return agentPullRequests
  }
  const requireProjectConfigs = (): ProjectConfigStore => {
    if (!projectConfigs) throw new Rejection('project-config-unavailable')
    return projectConfigs
  }
  conversations.setGitGuard((dirs) => git.guardAgent(dirs))
  service.setGitGuard((dirs) => git.guardAgent(dirs))
  conversations.setGitPreparation((dirs, run, options) => options.requireIdle ? git.withRepositories(dirs, run, options) : git.withRepositoryLock(dirs, run))
  worktrees.setGitRemoval((dirs, run) => git.withRepositoryLock(dirs, run))
  squads?.setGitLock((dirs, run) => git.withRepositoryLock(dirs, run))
  profiles?.setGitLock((dirs, run) => git.withRepositoryLock(dirs, run))
  const files = new ConversationFiles((id) => conversations.get(id))
  const previewProjects = (id: string) => {
    const conversation = conversations.get(id)
    return [...new Set([conversation.workspacePath, ...conversation.projectPaths, ...(conversation.referencePaths ?? [])])]
  }
  const codexScope = (stage: ReturnType<ConversationService['stages']>[number], roots: readonly string[]) => ({
    roots, threadId: stage.providerSessionId, startedAt: stage.startedAt,
    home: stage.account ? accounts?.home(stage.agent, stage.account) : undefined
  })
  const previews = new ConversationPreviews((id) => [
    ...previewProjects(id).map((path) => ({ path })), conversations.previewRoot(id),
    ...conversations.stages(id).flatMap((stage) => agentDescriptor(stage.agent).inlineVisualizations === 'codex'
      ? codexPreviewRoot(codexScope(stage, [])) : [])
  ])
  const mobilePreviews = new MobilePreviews(previews, (ref) => conversations.chatItem(ref.conversationId, ref.stageId, ref.itemId))
  const quick = new QuickRequests(accountQuickDeps((agent) => conversations.chatCatalog(agent), smallModels, accounts, (facts) => analytics?.quick(facts)))
  const translations = new TranslationService(quick)
  // Asked as the conversation's own small jobs are: its agent, its pick, its provider.
  const reviews = memories && profiles ? new AgentMemoryReviews({
    memories,
    chats: conversations,
    calls: (id) => profiles.calls(id),
    ask: async (id, prompt) => {
      const { agent } = conversations.get(id)
      return (await quick.ask(agent, prompt, chatSettings.current().titleModels[agent], {
        kind: 'memory', conversationId: id, baseline: () => conversations.costBaseline(id)
      }, conversations.quickProvider(id))).text
    },
    failed: (error) => console.error('[antumi-core] memory review failed', error)
  }) : null
  const formatSuggestions = new FormatSuggestions(quick)
  const agentDrafts = new AgentDrafts(quick, (id, agent) => conversations.quickProviderFor(id, agent))
  const promptEnhancer = new PromptEnhancer(quick, conversations)
  const danmaku = danmakuCorpus ? new DanmakuService({
    quick,
    corpus: danmakuCorpus,
    smallModels,
    routes: new DanmakuRoutes({
      environment: () => environment.current(),
      disabledAgents: () => chatSettings.current().disabledAgents ?? [],
      providers: () => modelProviders?.list() ?? [],
      providerFor: (id, agent) => conversations.quickProviderFor(id, agent),
      conversation: (id) => conversations.get(id),
      conversationProvider: (id) => conversations.quickProvider(id),
      smallJobModel: (agent) => chatSettings.current().titleModels[agent]
    })
  }) : null
  const danmakuService = (): DanmakuService => {
    if (!danmaku) throw new Rejection('danmaku-unavailable')
    return danmaku
  }
  conversations.setTitleGenerator(async (conversation, prompt) => (await quick.ask(conversation.agent, prompt,
    chatSettings.current().titleModels[conversation.agent], {
      kind: 'title', conversationId: conversation.id, baseline: () => conversations.costBaseline(conversation.id)
    }, conversations.quickProvider(conversation.id))).text)
  // The small model rewrites an agent's last reply as an issue's summary when it drafted none.
  writeback?.setCondenser(async (conversationId, platform, reply, guidance, audience) => {
    const conversation = conversations.get(conversationId)
    const { text } = await quick.ask(conversation.agent, condensePrompt(platform, reply, guidance, audience), chatSettings.current().titleModels[conversation.agent], undefined, conversations.quickProvider(conversationId))
    return condensedReport(text)
  })
  service.setBranchNamer(async (agent, title, modelProvider) => cleanSlug((await quick.ask(agent, slugPrompt(title), undefined, undefined,
    modelProvider ? conversations.quickProviderFor(modelProvider, agent) : undefined)).text))
  const cliInstaller = new AgentCliInstaller(environment, terminals)
  const ports = new PortService(sessions, () => ({ terminals: terminals.list(), conversations: conversations.listAll(), tasks: service.list() }))
  // An agent's own terminals: run in the conversation's folder unless it names another, and
  // asked about in the chat where the agent asks nothing for Antumi's MCP tools.
  const agentTerminals = new AgentTerminals(
    (id) => {
      const conversation = conversations.get(id)
      return { agent: conversation.agent, cwd: conversation.workspacePath }
    },
    (id, cwd, command) => terminals.run(id, cwd, command),
    (id, command, cwd) => conversations.askTerminal(id, command, cwd)
  )
  // A page of chat items as clients see them: a usage limit with what core means to do about it.
  const page = (id: string, before: string | undefined, limit: number | undefined, connection: Connection, beforeItem?: string) => {
    const result = conversations.chatPage(id, before, limit, beforeItem)
    const items = limits.decorate(smallModels?.decorate(result.items) ?? result.items)
    const decorated = { ...result, items: chatItemsFor(connection, pluginOrigins?.decorate(id, items) ?? items) }
    return connection.mobile ? fitMobileChatPage(decorated) : decorated
  }
  // The user going on with a task themselves: source automation no longer acts on it.
  const userActs = taskUserActs({ tasks: service, automatic: () => sources.automatic, squads })
  const userTask = userActs.takeover
  const userActed = async <T>(id: string, act: () => Promise<T>): Promise<T> => {
    conversations.attend(id)
    const since = limits.mark()
    const result = await act()
    limits.cancelFor(id, since)
    return result
  }
  // A message of the user's own takes an automatic run over; answering what its agent asked does not.
  const userSent = async <T>(id: string, act: () => Promise<T>): Promise<T> => {
    const result = await userActed(id, act)
    sources.automatic?.takeover(id)
    pullRequestWatcher?.userSpoke(id)
    return result
  }
  const taskChatReadyForPhone = (id: string): void => {
    const conversation = conversations.get(id)
    if (conversation.taskId) service.checkChatSend(conversation.taskId, conversation)
  }
  const guardChatChanges = (id: string): void => {
    const conversation = conversations.get(id)
    notChannel(id)
    profiles?.guardUser(id, true)
    squads?.guardUser(id, true)
    if (conversation.archivedAt != null) throw new Rejection('conversation-archived')
  }
  const guardTaskChat = (taskId: string, conversationId: string): void => {
    if (conversations.get(conversationId).taskId !== taskId) throw new Rejection('task-conversation')
    guardChatChanges(conversationId)
  }
  const resumeTaskChat = (id: string, allowBypass?: boolean, fromPhone = false) => {
    const { conversationId } = service.get(id)
    if (fromPhone) {
      if (!conversationId) throw new Rejection('no-chat')
      guardTaskChat(id, conversationId)
    }
    if (!conversationId) return service.resumeChat(id, allowBypass, true)
    return userActed(conversationId, () => {
      sources.automatic?.userResuming(conversationId)
      return service.resumeChat(id, allowBypass, true)
    })
  }
  // addition: what plugins added after the user's text, which goes to the agent with it; what reads
  // the user's words (repair replies, memory review) gets theirs alone. at: when the user sent it,
  // before that was asked for.
  const sendUserMessage = ({ id, text, images, queue, steer, ref, references, deliveryAttempt }: RpcParsedParams<'conversations.send'>, beforeSend?: () => void, addition?: PromptAddition, at = Date.now()) => {
    notChannel(id)
    const sent = addition ? withPromptAddition(text, references, addition) : { text, references }
    let repair: ReturnType<NonNullable<typeof sources.automatic>['beforeUserReply']>
    return userSent(id, async () => {
      // A delegation's or a squad's member only takes a message into the turn it is running.
      const { parentConversationId, squadRunId, taskId } = conversations.get(id)
      if (steer && !queue && (parentConversationId || squadRunId)) {
        profiles?.guardUser(id)
        squads?.guardUser(id)
        await conversations.steer(id, sent.text, images, ref, sent.references, deliveryAttempt)
      } else {
        profiles?.guardUser(id, true)
        squads?.guardUser(id, true)
        // Its agent started before the account was signed in as another: a task's comes back through its task.
        if (taskId && !steer && !squadRunId && await conversations.leaveChangedSignIn(id)) await service.resumeChat(taskId, undefined, true)
        const messageRef = ref ?? randomUUID()
        repair = sources.automatic?.beforeUserReply(id, text, messageRef, !queue && !steer)
        try {
          await conversations.send(id, sent.text, images, queue, steer, messageRef, sent.references, true, beforeSend, deliveryAttempt)
        } catch (error) {
          repair?.(false)
          throw error
        }
      }
      reviews?.userSaid(id, text)
      memory?.said(id, text, ref, references, 'own', at)
      return OK
    }).then((result) => {
      repair?.(true)
      return result
    })
  }
  const interruptUserTurn = async (id: string, check?: () => void, settle = false, target?: { sessionId: string; interruptTurnKey: string }) => {
    if (target && !conversations.matchesInterruptTurn(id, target.sessionId, target.interruptTurnKey)) return OK
    check?.()
    sources.automatic?.cancelRepairReply(id)
    const { agentCallId, parentConversationId } = conversations.get(id)
    if (target) {
      // Only ordinary chats expose a target. Do not redirect a stale click to a new managed run.
      await profiles?.cancelForParent(id, () => conversations.matchesInterruptTurn(id, target.sessionId, target.interruptTurnKey))
      await conversations.interrupt(id, target)
    } else await stopTurn({ conversations, profiles, squads }, id, check)
    if (settle && !(agentCallId && parentConversationId)) await conversations.settled(id)
    return OK
  }
  const answeredAsUser = async <T>(id: string, requestId: string, answer: () => Promise<T>): Promise<T> => {
    notChannel(id)
    squads?.guardUser(id)
    conversations.userAnswers(id, requestId)
    const answered = await answer()
    schedules.userSeen(id)
    sources.automatic?.answered(id)
    pullRequestWatcher?.userSpoke(id)
    return answered
  }
  const respondAsUser = async (id: string, requestId: string, answer: ChatAnswer) => {
    await answeredAsUser(id, requestId, () => conversations.respond(id, requestId, answer))
    return OK
  }
  const continueAsUser = (id: string, allowBypass?: boolean, skipProjectSetup?: boolean, beforeStart?: () => void) => {
    notChannel(id)
    return userActed(id, () => {
      profiles?.guardUser(id, true)
      squads?.guardUser(id, true)
      sources.automatic?.userResuming(id)
      return conversations.continue(id, allowBypass, undefined, skipProjectSetup, true, beforeStart)
    })
  }
  wechat?.setActions({
    // The owner's own words too, so the memory store is asked; other plugins' context stays out.
    send: (id, text, ref, check) => {
      const message = { id, text, ref, queue: false, steer: false }
      const at = Date.now()
      const adding = additions.remembered(id, text, ref)
      return adding ? additions.sending(id, adding, (addition) => sendUserMessage(message, check, addition ?? undefined, at)) : sendUserMessage(message, check)
    },
    interrupt: interruptUserTurn,
    resume: (id, check, agentId) => {
      const beforeStart = () => {
        check()
        // An agent's home starts in the agent's own permissions: the user gave WeChat the agent
        // knowing so. Any other conversation only goes on as it already ran, asking first.
        if (agentId) {
          const profile = profiles?.saved(agentId)
          if (!profile || !canBindWechatAgent(profile) || !isHome(conversations.get(id), profile)) throw new Rejection('wechat-binding-unavailable')
        } else if (conversations.allowsBypass(id) || ['bypass', 'fullAccess', 'danger-full-access'].includes(conversations.get(id).chatOptions?.permissionMode ?? '') ||
            !conversations.stages(id).length) throw new Rejection('wechat-resume-permission')
      }
      beforeStart()
      return continueAsUser(id, undefined, true, beforeStart)
    },
    respond: respondAsUser
  })
  const squadService = () => {
    if (!squads) throw new Rejection('squad-unavailable')
    return squads
  }
  const skillsLibrary = () => {
    if (!skills) throw new Rejection('skills-unavailable')
    return skills
  }
  const mcpServerStore = () => {
    if (!mcpServers) throw new Rejection('mcp-unavailable')
    return mcpServers
  }
  // Drawing with a conversation's own WorkBuddy account (workbuddy-drawing.ts).
  const drawing = workbuddyDrawing({
    conversations: { get: (id) => conversations.get(id), accountOf: (id, agent) => conversations.accountOf(id, agent) },
    accounts: { drawAuth: async (agent, id) => { if (!accounts) throw new Rejection('accounts-unavailable'); return accounts.drawAuth(agent, id) } },
    store: attachments.store,
    imageModels,
    drawImage
  })
  // Filming with a conversation's own WorkBuddy account (workbuddy-filming.ts); a finished video goes into the conversation's folder.
  const filming = workbuddyFilming({
    conversations: { get: (id) => conversations.get(id), accountOf: (id, agent) => conversations.accountOf(id, agent), outputDirectory: (id) => conversations.previewDirectory(id) },
    accounts: { drawAuth: async (agent, id) => { if (!accounts) throw new Rejection('accounts-unavailable'); return accounts.drawAuth(agent, id) } },
    models: videoModels,
    startVideo,
    videoStatus,
    download: downloadVideo
  })
  const workbuddyPluginStore = () => {
    if (!workbuddyPlugins) throw new Rejection('workbuddy-plugins-unavailable')
    return workbuddyPlugins
  }
  const accountStore = () => {
    if (!accounts) throw new Rejection('accounts-unavailable')
    return accounts
  }
  const imports = () => {
    if (!sessionImports) throw new Rejection('session-import-unavailable')
    return sessionImports
  }
  const workbenches = sessionImports && projectConfigs ? new WorkbenchImports(projects, projectConfigs, sessionImports) : null
  const workbenchImports = () => {
    if (!workbenches) throw new Rejection('session-import-unavailable')
    return workbenches
  }
  const ccSwitchImport = modelProviders ? new CcSwitchImport(modelProviders) : null
  const ccSwitchImporter = () => {
    if (!ccSwitchImport) throw new Rejection('model-providers-unavailable')
    return ccSwitchImport
  }
  const modelProviderStore = () => {
    if (!modelProviders) throw new Rejection('model-providers-unavailable')
    return modelProviders
  }
  // A conversation's to-dos, once it is known to be one.
  const todosOf = (id: string) => {
    if (!todos) throw new Rejection('todos-unavailable')
    conversations.get(id)
    return todos
  }
  // The routine whose runs' to-dos an agent in this conversation may read and tick.
  const todoRoutine = (id: string) => conversations.get(id).routineId ?? routines.todoRun(id)?.routineId ?? null
  const createFromSourceDraft = async (id: string, draftId: string, task: RpcParsedParams<'tasks.create'>) => {
    const automatic = sources.automatic
    const run = automatic?.pending(id)
    const draft = automatic?.taskDraft(id)
    if (!automatic || !run || draft?.id !== draftId) throw new Rejection('source-draft-changed', '任务草稿已更新，请重新打开')
    const conversation = conversations.get(id)
    if (!conversation.source || conversation.archivedAt != null) throw new Rejection('not-found', '分析事项的来源不存在')
    const reserved = service.taskForInvestigation(id)
    const context = await sources.taskDraftContext(run, conversation.source, reserved?.sourceInvestigationOnly ? reserved.id : undefined)
    const created = await service.createTask(task, { ...context, squad: run.squad, repos: draft.task.repos, link: automatic.draftLink(id, draftId) })
    sources.fixLinked(created)
    automatic.draftConsumed(id)
    return created
  }

  const startRepair = async (id: string, draftId: string, requestedMode?: ChatPermissionMode) => {
    const reserved = service.taskForInvestigation(id)
    const existing = reserved?.sourceInvestigationOnly ? null : reserved
    const isSameRepair = (task: NonNullable<typeof existing>) => task.id === draftId || service.sourceRepairDraftId(task.id) === draftId
    if (existing && !isSameRepair(existing)) throw new Rejection('source-draft-changed', '这个事项已有其他任务')
    const draft = sources.automatic?.taskDraft(id)
    const proposal = draft?.id === draftId ? draft.task : null
    const squadId = existing ? existing.squadId : draft?.squadId
    const squad = squadId ? sources.automatic?.pending(id)?.squad : undefined
    // A draft given to a saved agent starts as the agent is saved now.
    const given = !existing && proposal?.profileId ? profiles?.saved(proposal.profileId) ?? null : null
    if (!existing && proposal?.profileId) {
      const blocker = checkExecutorProfile(given)
      if (!given || blocker) throw new Rejection(blocker ?? 'profile-not-found', EXECUTOR_UNFIT[blocker ?? 'profile-not-found'])
    }
    const agent = existing?.agent ?? given?.agent ?? proposal?.agent
    if (!agent) throw new Rejection('source-draft-changed', '任务草稿已更新，请重新打开')
    if (existing && existing.status !== 'pending' && existing.status !== 'running') return existing
    if (existing?.conversationId && conversations.sourceDeliveryReceipt(id, `source-draft-start:${existing.id}`, 'uncertain')?.state === 'submitted') return existing
    const permissionMode = requestedMode ?? existing?.launch.permissionMode ?? (given ? await profiles?.heldMode(given) : null) ?? (squad ? 'ask' : await conversations.interactiveRepairMode(agent))
    const launch = existing?.launch ?? (given ? { model: given.model, effort: given.effort, modelProvider: given.modelProvider } : proposal)
    if (launch && !squadId && (requestedMode || !existing)) {
      await conversations.validateStartOptions(agent, { permissionMode, model: launch.model, effort: launch.effort, requirePermissionMode: requestedMode !== undefined }, launch.modelProvider ?? undefined)
    }
    if (!existing && proposal) {
      const origin = conversations.get(id)
      const configured = sources.automatic?.pending(id)?.config?.projectPaths ?? []
      const registered = new Set(await Promise.all([...projects.recent(), ...configured, ...origin.projectPaths].map((dir) => realpath(dir).catch(() => null))))
      for (const { path } of proposal.repos) {
        const project = await realpath(path).catch(() => null)
        if (!project || !registered.has(project)) throw new Rejection('source-project-unknown', '请在执行方案里选择已登记的项目')
      }
    }
    const current = service.taskForInvestigation(id)
    const linked = current?.sourceInvestigationOnly ? null : current
    if (linked && !isSameRepair(linked)) throw new Rejection('source-draft-changed', '这个事项已有其他任务')
    const task = linked ?? (proposal && await createFromSourceDraft(id, draftId, {
      title: proposal.title, details: proposal.details, repos: proposal.repos.map(({ path }) => path), agent,
      dependsOn: proposal.dependsOn,
      ...(squadId ? { squadId } : given ? { profileId: given.id, launch: { permissionMode } } : { launch: { modelProvider: proposal.modelProvider, model: proposal.model, effort: proposal.effort, permissionMode } })
    }))
    if (!task) throw new Rejection('source-draft-changed', '任务草稿已更新，请重新打开')
    sources.automatic?.takeover(id)
    if (squad && squad.id === task.squadId) return squadService().start(task.id, requestedMode === 'bypass', { permissionMode, source: { squad, automatic: false } })
    return service.start(task.id, requestedMode === 'bypass', undefined, { permissionMode })
  }
  sources.automatic?.setRepairStarter(startRepair)

  return {
    'support.starStatus': () => projectStar?.check() ?? { state: 'unavailable' },
    'support.star': ({ identity }) => projectStar?.star(identity) ?? { ok: false, problem: 'unavailable' },
    // A client that does not read GitLab links is sent none (pull-request-readers).
    'pullRequests.check': async ({ taskId, repoPath }, connection) => eligibilityFor(connection, await requirePullRequests().check(taskId, repoPath)),
    'pullRequests.baseBranches': ({ taskId, repoPath }) => requirePullRequests().baseBranches(taskId, repoPath),
    'pullRequests.draft': async ({ taskId, repoPath, base }) => {
      const task = service.get(taskId)
      if (!task.agent) throw new Rejection('missing-agent')
      const context = await requirePullRequests().draftContext(taskId, repoPath, base)
      const { conversationId } = task
      const answer = await quick.ask(task.agent, pullRequestPrompt(context), undefined, {
        kind: 'pullRequest', conversationId, baseline: () => conversationId ? conversations.costBaseline(conversationId) : EMPTY_BASELINE
      }, conversationId ? conversations.quickProvider(conversationId) : undefined)
      return { ...parsePullRequestDraft(answer.text, context), model: answer.model }
    },
    'pullRequests.create': async (fields, connection) => linkFor(connection, await requirePullRequests().create(fields, { hosts: hostsRead(connection) })),
    'pullRequests.list': ({ taskId }, connection) => linksFor(connection, requirePullRequests().list(taskId)),
    'pullRequests.listAll': (_, connection) => linksFor(connection, requirePullRequests().listAll()),
    'pullRequests.refresh': async ({ taskId, repoPath }, connection) => linksFor(connection, await requirePullRequests().refresh(taskId, repoPath, true)),
    'pullRequests.add': ({ taskId, url }, connection) => requirePullRequests().add(taskId, url, hostsRead(connection)),
    'pullRequests.discover': async ({ id }) => { await requirePullRequests().discover(id); return OK },
    'pullRequests.unlink': ({ taskId, repoPath }) => { requirePullRequests().unlink(taskId, repoPath); return OK },
    'pullRequests.watch': ({ taskId, open }, connection) => { requirePullRequests().watch(taskId, open, connection); return OK },
    'pullRequests.merge': async ({ taskId, repoPath, method, expectedHeadSha }, connection) => linkFor(connection, await requirePullRequests().merge(taskId, repoPath, method, expectedHeadSha)),
    'pullRequests.setWatch': async ({ taskId, repoPath, on, autoPush }, connection) => linkFor(connection, await requireWatcher().set(taskId, repoPath, on, { autoPush })),
    'pullRequests.agentWatch': ({ conversationId, repoPath, on }) => {
      const links = requirePullRequests().list(conversationId).filter((link) => !repoPath || link.repoPath === repoPath)
      const [link] = links
      if (!link) throw new Rejection('pull-request-not-found', '这条会话没有 PR。')
      if (links.length > 1) throw new Rejection('invalid-params', `有多个项目的 PR，用 repoPath 说明是哪个：${links.map((each) => each.repoPath).join('、')}`)
      return requireWatcher().set(conversationId, link.repoPath, on, { byAgent: true })
    },
    'pullRequests.agentCreate': ({ conversationId, ...fields }) => requireAgentPullRequests().run(conversationId, fields),
    'pullRequests.handoff': ({ taskId, repoPath, kind, ids }) => {
      const { conversationId } = requirePullRequests().owner(taskId)
      const run = async () => {
        const task = await requirePullRequests().handoff(taskId, repoPath, kind, ids)
        pullRequestWatcher?.handedOver(taskId, repoPath, ids)
        return task
      }
      return conversationId ? userSent(conversationId, run) : run()
    },
    ...pluginRpcHandlers(plugins, pluginParts),
    'agentProfiles.draft': (ask) => agentDrafts.draft(ask),
    'prompts.enhance': (ask) => promptEnhancer.enhance(ask),
    'agentProfiles.fetchMarkdown': ({ url }) => fetchAgentMarkdown(url),
    'agentProfiles.listMarkdown': ({ url }) => listAgentMarkdown(url),
    'agentProfiles.list': (_params, connection) => profileService().list().filter((profile) => readsAgent(connection, profile.agent)),
    'agentProfiles.save': ({ id, groupId, ...fields }) => {
      const saved = profileService().save(fields, id, groupId)
      onOwnerProfileSaved?.(saved)
      return saved
    },
    'agentProfiles.setGroup': ({ ids, groupId }) => profileService().setGroup(ids, groupId),
    'agentGroups.list': () => profileService().groups(),
    'agentGroups.save': ({ id, name }) => profileService().saveGroup(name, id),
    'agentGroups.delete': ({ id }) => { profileService().deleteGroup(id); return OK },
    'agentProfiles.archive': ({ id, archived }) => profileService().archive(id, archived),
    'agentProfiles.deleteCheck': ({ id }) => profileService().deleteCheck(id, profileDeletionDependencies(id)),
    'agentProfiles.delete': ({ id }) => profileService().delete(id, profileDeletionDependencies(id)),
    'agentProfiles.openHome': ({ id }) => profileService().openHome(id),
    'agentProfiles.resetHome': ({ id }) => profileService().resetHome(id),
    'agentProfiles.work': ({ id }) => {
      if (!profileService().saved(id)) throw new Rejection('profile-not-found', '智能体不存在')
      const connections = channels?.list(id) ?? []
      return agentWork(id, {
        tasks: service.list(), channels: connections, calls: profileService().openCallsTo(id),
        title: (conversationId) => { try { return conversations.get(conversationId).title } catch { return '' } },
        routines: routines.list(), runs: (routineId, limit) => routines.runs(routineId, null, limit),
        // Its open threads and its own conversations are among the listed ones.
        conversations: conversations.list(),
        handedOut: (conversationId) => ({
          calls: profileService().calls(conversationId), teams: squadCalls?.list(conversationId) ?? [], tasks: taskCalls?.list(conversationId) ?? []
        }),
        asks: (conversationId) => conversations.userAsks(conversationId)
      })
    },
    'agentProfiles.finishedCalls': ({ id }) => ({ count: profileService().finishedCalls(id) }),
    'agentProfiles.available': ({ id }) => profileService().available(id),
    'agentMemories.list': ({ profileId }) => memoryService().list(profileId),
    'agentMemories.save': ({ profileId, id, text, project }) => memoryService().save(profileId, text, project, id),
    'agentMemories.remove': ({ id }) => { memoryService().remove(id); return OK },
    'agentMemories.accept': ({ id }) => memoryService().accept(id),
    'agentMemories.clear': ({ profileId }) => { memoryService().clear(profileId); return OK },
    'agentMemories.configure': ({ profileId, ...settings }) => { memoryService().configure(profileId, settings); return OK },
    'agentMemories.pending': () => ({ counts: memoryService().pendingCounts() }),
    'agentMemories.history': ({ profileId, limit }) => ({ records: memoryService().history(profileId, limit) }),
    'agentMemories.clearHistory': ({ profileId }) => { memoryService().clearHistory(profileId); return OK },
    'agentMemories.undo': ({ id }) => memoryService().undo(id),
    'agentMemories.scope': ({ conversationId }) => memoryService().of(conversationId),
    'agentMemories.remember': ({ conversationId, ...input }) => memoryService().remember(conversationId, input),
    'agentMemories.forget': ({ conversationId, id }) => ({ ...OK, text: memoryService().forget(conversationId, id).text }),
    'agentMemories.note': ({ conversationId, profileId, ...input }) => memoryService().note(conversationId, profileId, input),
    'agentMemories.readHistory': ({ conversationId, ...read }) => { memoryService().readHistory(conversationId, read); return OK },
    'agentCalls.list': ({ id, read }, connection) => {
      // Reading on a phone observes progress; only the caller's own status tool consumes delivery.
      if (connection.mobile && read) throw new Rejection('mobile-not-allowed', 'a phone cannot consume a delegation result')
      return read ? profileService().read(id) : profileService().calls(id)
    },
    'agentCalls.targets': ({ id }) => profileService().targets(id),
    'conversations.mentionTargets': (options) => ({ agents: profileService().draftTargets(options.profileId), squads: teamCalls().draftTargets(options) }),
    'agentCalls.dispatch': ({ id, profileId, agent, modelProvider, model, effort, capability, instruction, ref, workspace, scope, permissionMode, serviceTier, agentServiceTier }) => {
      if (agentServiceTier && !chatSettings.current().allowAgentFast) throw new Rejection('invalid-params', '用户没有在设置里允许智能体为委派选择速度档：请不传 serviceTier，按默认速度委派')
      const target = profileId && !agent ? profileId : agent && !profileId ? { agent, modelProvider, model, effort, capability } : null
      if (!target) throw new Rejection('invalid-params', '请指定 profileId 或 agent 之一')
      return profileService().dispatch(id, target, instruction, ref, workspace, scope, permissionMode, capability, agentServiceTier ?? serviceTier)
    },
    'agentCalls.cancel': ({ id, callId }) => profileService().cancel(id, callId),
    'agentCalls.resumeCheck': ({ id, callId }) => profileService().resumeCheck(id, callId),
    'agentCalls.resume': ({ id, callId, note }) => profileService().resume(id, callId, note),
    'agentCalls.redirect': ({ id, callId, note }) => profileService().redirect(id, callId, note),
    'agentCalls.steer': async ({ id, callId, text, by }) => { const followUp = await profileService().steer(id, callId, text, by); return { ...OK, ...(followUp ? { followUp } : {}) } },
    // One answer tool for both: a task call's question is answered as a member's is.
    'agentCalls.reply': ({ id, callId, questionId, answer, by }, connection) => {
      // A phone answers as the user, never as the caller's agent.
      if (connection.mobile && by && by !== 'user') throw new Rejection('mobile-not-allowed', 'a phone answers as the user')
      return taskCalls?.owns(callId)
        ? taskCalls.reply(id, callId, answer, by ?? 'user', questionId)
        : profileService().reply(id, callId, answer, by ?? 'user', questionId)
    },
    'conversations.askUser': ({ id, ...asked }) => conversations.askUser(id, asked),
    'conversations.propose': ({ id, proposal }) => conversations.propose(id, proposal),
    'conversations.acceptProposal': ({ id, requestId, edited }) => answeredAsUser(id, requestId, async () => conversations.acceptProposal(id, requestId, edited)),
    'conversations.mayAskUser': ({ id }) => ({ allowed: conversations.mayAskUser(id) }),
    'conversations.wakeMe': ({ id, ...input }) => conversations.wakeMe(id, input),
    'conversations.cancelWake': ({ id, wakeId }) => conversations.cancelWake(id, wakeId),
    'conversations.mayWake': ({ id }) => ({ allowed: conversations.mayWake(id) }),
    'conversations.askCaller': ({ id, text, options }) => !conversations.get(id).agentCallId && taskCalls?.ofConversation(id)
      ? taskCalls.ask(id, text, options)
      : profileService().ask(id, text, options),
    'squadCalls.targets': ({ id }) => teamCalls().targets(id),
    'squadCalls.dispatch': ({ id, squadId, instruction, ref, images, permissionMode, projects }) => teamCalls().dispatch(id, squadId, instruction, ref, images, permissionMode, projects),
    'squadCalls.list': ({ id, read }) => teamCalls().list(id, read),
    'squadCalls.cancel': ({ id, callId }) => teamCalls().cancel(id, callId),
    'taskCalls.dispatch': ({ id, ...input }) => handedOutTasks().dispatch(id, input),
    'taskCalls.list': ({ id, read }, connection) => {
      if (connection.mobile && read) throw new Rejection('mobile-not-allowed', 'a phone cannot consume a delegation result')
      return handedOutTasks().list(id, read)
    },
    'taskCalls.message': ({ id, callId, text, by }, connection) => {
      // A phone sends a task back from its acceptance card, in the user's words, and nothing else.
      if (connection.mobile && (by !== 'user' || handedOutTasks().list(id).find((call) => call.id === callId)?.state !== 'review')) {
        throw new Rejection('mobile-not-allowed', 'a phone sends a handed-out task back only at review, as the user')
      }
      return handedOutTasks().message(id, callId, text, by ?? 'caller')
    },
    'taskCalls.cancel': ({ id, callId }) => handedOutTasks().cancel(id, callId),
    'taskCalls.ofConversation': ({ id }) => handedOutTasks().ofConversation(id),
    'squads.list': () => squadService().list(),
    'squads.create': (fields) => squadService().create(fields),
    'squads.update': ({ id, ...fields }) => {
      // An older desktop does not know `nodeId` and strips it on save; keep the existing remote
      // binding (and its repo path) rather than silently turning a remote member into a local one
      // (FR-08). A new desktop clearing the binding sends null explicitly.
      const existing = squadService().get(id)
      const members = existing
        ? fields.members.map((member) => {
          if (member.nodeId !== undefined) return member
          const previous = existing.members.find((item) => item.id === member.id)
          return previous?.nodeId ? { ...member, nodeId: previous.nodeId, repoPath: member.repoPath ?? previous.repoPath, repoUrl: member.repoUrl ?? previous.repoUrl, repoDir: member.repoDir ?? previous.repoDir } : member
        })
        : fields.members
      return squadService().update(id, { ...fields, members })
    },
    'squads.archive': ({ id, archived }) => squadService().archive(id, archived),
    'squads.activeRuns': () => squadService().activeRuns(),
    'squads.finishedWorks': ({ id }) => squadService().finishedWorks(id),
    'squads.runs': ({ id }) => squadService().runs(id),
    'squads.start': ({ id, squadId, plan, planFirst, permissionMode, allowBypass }) => squadService().start(id, allowBypass, { permissionMode, recall: true }, squadId, plan, planFirst),
    'squads.control': ({ id, action }) => squadService().control(id, action),
    'squads.grantBypass': ({ id }) => squadService().grantBypass(id),
    'squads.setPermissionMode': ({ id, permissionMode }) => squadService().setPermissionMode(id, permissionMode),
    'squads.setMemberModel': ({ id, memberId, model, effort }) => squadService().setMemberModel(id, memberId, { model, effort }),
    'squads.retry': ({ id, workId }) => squadService().retry(id, workId),
    'squads.handoffMember': ({ id, agent, note, model, effort, permissionMode, modelProvider }) => squadService().handoffMember(id, agent, { model, effort, permissionMode, modelProvider }, note),
    'squads.roster': ({ id }) => squadService().roster(id),
    'squads.dispatch': async ({ id, memberId, instruction, capability, retryOf, scope, workspace }) => {
      // Cross-host reroute (feature federated-squads, PRD §7): a member bound to another node never
      // enters this node's local queue. Its work leaves through the forwarder, which records the
      // RemoteWork and dials the peer; a refusal rejects back to the leader. Without a forwarder (no
      // channel hub) the work falls back to the local queue, as before the reroute existed.
      const run = squadService().roster(id)
      const member = run?.squad.members.find((each) => each.id === memberId)
      if (run && member?.nodeId && forward) {
        // The executor takes the work under its ref and builds a session of its own (FR-03): it
        // needs to know which agent to run and which repository the work is about. Name the work id
        // here so the executor records it under the same id: its result rides back by that id and
        // must find this node's record (FR-05). The initiator holds the durable record and the UI
        // reads it from here, so it is stored locally too — the forwarder only carries the request.
        const workId = randomUUID()
        const fields: RemoteWorkDispatch = {
          squadRunId: run.id, memberId, peerId: member.nodeId, workId,
          // One ref per dispatch: a second work for the same member in the same run must open a
          // fresh session, never reuse the terminal record under a fixed `:1` ref.
          ref: `squad:${run.id}:${memberId}:${randomUUID().slice(0, 8)}`, instruction, capability,
          // FR-03/HC-02: only a path declared by the executor may go over the wire. The
          // initiator's own primaryRepoPath is never sent to the other node.
          agent: member.agent, repoPath: member.repoPath ?? undefined,
          repoUrl: member.repoUrl ?? undefined, repoDir: member.repoDir ?? undefined,
          // FR-07/FR-09: carry the member's permission mode and identity so the executor starts
          // the session with it and resolves its own local LLM profile.
          permissionMode: member.permissionMode ?? null, model: member.model ?? member.profile?.model ?? null,
          modelProvider: member.modelProvider ?? member.profile?.modelProvider ?? null,
          effort: member.effort ?? member.profile?.effort ?? null, memberName: member.name
        }
        // Forward first so a validation refusal from the peer rejects to the leader without
        // leaving a work behind. A channel that is simply down is different (FR-06): the work
        // stays queued here under the shared id, and the queue sweep fails it after the timeout
        // so the leader can retry it when the node comes back.
        let forwarded: RemoteWork | null = null
        try {
          forwarded = await forward(member.nodeId, fields)
        } catch (error) {
          const transient = peerChannelTransient(error)
          if (!transient) throw error
          return remoteWorkAsSquadWork(remoteWorkService().dispatch(fields))
        }
        const work = remoteWorkService().dispatch(fields)
        // The executor resolves repoPath against its own declared projects; keep that path so the
        // one-shot branch fetch reads the executor's checkout, not this node's (FR-03/FR-05).
        if (forwarded.repoPath) remoteWorkService().setRepoPath(work.id, forwarded.repoPath)
        // The leader's agent tool sees this node's record; both nodes hold the same id, so the
        // executor's eventual result finds the record above (FR-03/FR-05).
        return remoteWorkAsSquadWork(remoteWorkService().get(work.id))
      }
      return squadService().dispatch(id, memberId, instruction, capability, retryOf, scope, workspace)
    },
    'squads.steer': async ({ id, workId, text }) => { await squadService().steer(id, workId, text); return OK },
    'squads.finish': async ({ id, summary }) => { await squadService().finish(id, summary); return OK },
    'git.openProject': async ({ path }) => {
      const project = await git.openProject(path)
      projects.remember([project.project])
      return project
    },
    'git.status': (target) => git.status(target),
    'git.favorite': async ({ ref, favorite, ...target }) => { await git.favorite(target, ref, favorite); return OK },
    'git.history': ({ ref, offset, query, tips, ...target }) => git.history(target, ref, offset, query, tips),
    'git.detail': ({ sha, parent, ...target }) => git.detail(target, sha, parent),
    'git.containing': ({ sha, ...target }) => git.containing(target, sha),
    'git.diff': ({ base, sha, file, ...target }) => git.diff(target, base, sha, file),
    'git.compare': ({ ref, direct, ...target }) => git.compare(target, ref, direct),
    'git.execute': ({ action, ...target }) => git.execute(target, action),
    'git.outgoing': ({ remote, name, ...target }) => git.outgoing(target, remote, name),
    'git.commitMessage': async ({ model, ...target }) => {
      const { agent, dir } = git.writer(target)
      const context = await commitContext(dir)
      const conversationId = target.kind === 'conversation' ? target.id : target.kind === 'task' ? service.get(target.id).conversationId : null
      const answer = await quick.ask(agent, commitMessagePrompt(context), model, {
        kind: 'commitMessage', conversationId,
        baseline: () => conversationId ? conversations.costBaseline(conversationId) : EMPTY_BASELINE
      }, conversationId ? conversations.quickProvider(conversationId) : undefined)
      return { message: cleanCommitMessage(answer.text), model: answer.model }
    },
    'pets.list': ({ refresh }) => petLibrary().list(refresh),
    'pets.install': ({ id }) => petLibrary().install(id),
    'pets.cancel': ({ id }) => { petLibrary().cancel(id); return OK },
    'pets.remove': ({ id }) => petLibrary().remove(id),
    'pets.read': async ({ id }, connection) => {
      const resource = await petLibrary().read(id)
      if (isCodexPetResource(resource) && codexSpritesheetFile(resource.manifest) === 'spritesheet.png' && !connection.reads?.has(PET_PNG_READ)) {
        throw new Rejection('pet-client-upgrade-required', 'PNG pets require a newer Antumi client')
      }
      return resource
    },
    'pets.importLocal': ({ path, conflict, source }, connection) => petLibrary().importLocal(path, conflict, source, connection.reads?.has(PET_PNG_READ) ?? false),
    'pets.scanLocal': () => petLibrary().scanLocal(),
    'pets.communitySearch': (params) => petLibrary().communitySearch(params),
    'pets.communityPreview': async (params, connection) => {
      const preview = await petLibrary().communityPreview(params)
      if (preview.mimeType === 'image/png' && !connection.reads?.has(PET_PNG_READ)) {
        throw new Rejection('pet-client-upgrade-required', 'PNG pet previews require a newer Antumi client')
      }
      return preview
    },
    'pets.communityInstall': (params, connection) => petLibrary().communityInstall(params, connection.reads?.has(PET_PNG_READ) ?? false),
    'system.hello': ({ client, reads }, connection) => {
      connection.reads = new Set(reads ?? [])
      if (client?.kind === 'mobile') mobileService().authorize(connection, client.deviceId)
      if (client?.kind === 'web') webService().authorize(connection, client.deviceId)
      // From here on the connection may only run that conversation's tools.
      if (client?.kind === 'channel-tools') {
        if (!conversations.get(client.conversationId).channel) throw new Rejection('channel-not-found', 'this conversation answers no channel')
        holdToChannelTools(connection, client.conversationId)
      }
      // The bridge on the other node's machine claims this loopback connection as its pairing
      // record's (design-T9b §6.2): from here on core holds it to PEER_METHODS for that side.
      if (client?.kind === 'peer') peerService().claim(connection, client)
      return hello()
    },
    'channels.list': ({ profileId }) => channelService().list(profileId),
    'channels.save': async (input) => {
      // Saving credentials can yield before the connection's profile references are on disk.
      savingChannels.add(input)
      try { return await channelService().save(input) }
      finally { savingChannels.delete(input) }
    },
    'channels.remove': ({ id }) => channelService().remove(id),
    'channels.pairOwner': ({ id }) => channelService().pairOwner(id),
    'channels.unpairOwner': ({ id }) => channelService().unpairOwner(id),
    'channels.requests': ({ channelId, before, limit }) => channelService().requests(channelId, before ?? null, limit),
    'channels.readiness': () => channelService().readiness(),
    'channels.toolCalls': ({ requestId }) => channelService().toolCalls(requestId),
    'channels.taskReports': ({ taskId }) => channelService().taskReports(taskId),
    'channels.taskFeedback': ({ taskId }) => channelService().taskFeedback(taskId),
    'channels.continueTask': ({ taskId }) => userTask(taskId, () => channelService().continueTask(taskId)),
    'channelTools.call': ({ conversationId, tool, arguments: args }, connection) => {
      // Only Antumi's MCP server for that conversation asks, never a client for another's.
      if (!ownsChannelTools(connection, conversationId)) throw new Rejection('channel-tools-only', 'only a channel conversation\'s own tools may call this')
      return channelService().callTool(conversationId, tool, args)
    },
    'channelTools.list': ({ conversationId }, connection) => {
      if (!ownsChannelTools(connection, conversationId)) throw new Rejection('channel-tools-only', 'only a channel conversation\'s own tools may list these')
      return channelService().toolSpecs(conversationId)
    },
    'wechatRemote.status': (_, connection) => {
      const status = wechatService().status()
      connection.watchingWechat = true
      return status
    },
    'wechatRemote.beginPairing': () => wechatService().beginPairing(),
    'wechatRemote.cancelPairing': ({ id }) => wechatService().cancelPairing(id),
    'wechatRemote.submitPin': ({ id, pin }) => wechatService().submitPin(id, pin),
    'wechatRemote.confirmPairing': ({ id, conversationId }) => wechatService().confirmPairing(id, conversationId),
    'wechatRemote.bindConversation': ({ conversationId, retainAllowed }) => wechatService().bindConversation(conversationId, retainAllowed),
    'wechatRemote.setConversationAccess': ({ conversationId, allowed }) => wechatService().setConversationAccess(conversationId, allowed),
    'wechatRemote.bindAgent': ({ profileId, retainAllowed }) => { profileService(); return wechatService().bindAgent(profileId, retainAllowed) },
    'wechatRemote.setAgentAccess': ({ profileId, allowed }) => { profileService(); return wechatService().setAgentAccess(profileId, allowed) },
    'wechatRemote.setNotification': ({ kind, enabled }) => wechatService().setNotification(kind, enabled),
    'wechatRemote.setEnabled': ({ enabled }) => wechatService().setEnabled(enabled),
    'wechatRemote.remove': () => wechatService().remove(),
    // Nodes this computer trusts (feature federated-squads, FR-01). The pairing flow adds one over
    // the SSH channel; the owner confirms or refuses a request here on this computer. Neither is a
    // PEER_METHOD: a paired node must never confirm or refuse a request on this owner's behalf.
    'peers.list': () => peerService().list(),
    'peers.add': (fields) => peerService().add(fields),
    // The one-time SSH trust bootstrap: the far node's password, given once, installs this
    // machine's public key on it and is dropped the moment the run ends. Local-only — never a
    // PEER_METHOD, and never reachable from a paired node's connection.
    'peers.installKey': async ({ destination, password }, connection) => {
      if (connection.peer) throw new Rejection('not-allowed', '该方法不在跨机白名单内')
      return installPeerKey(destination, password, nodePeerKeyHost())
    },
    // FR-01: start (or retry) the pairing with a node this computer added; the handshake waits for
    // the far node's owner. Local-only — never a PEER_METHOD.
    'peers.connect': async ({ id }, connection) => {
      if (connection.peer) throw new Rejection('not-allowed', '该方法不在跨机白名单内')
      if (!peerConnect) throw new Rejection('channel-unavailable', '节点通道不可用')
      await peerConnect(id)
      return OK
    },
    'peers.remove': async ({ id }) => {
      const held = peerService().get(id)
      // Only a live pairing has sync state to clear: a revoked record was cleaned up when it was
      // revoked and a request that never paired has nothing to drop (FR-01/FR-09).
      if (held.status === 'paired' && onPeerRemoved) await onPeerRemoved(id, held.nodeId)
      peerService().remove(id)
      return OK
    },
    'peers.confirm': ({ requestId, nodeId, publicKeyFingerprint }, connection) => { if (connection.peer) throw new Rejection('not-allowed', '该方法不在跨机白名单内'); guardPeerCall(connection, 'peers.confirm'); peerService().confirm({ requestId, nodeId, publicKeyFingerprint }); pairPusher?.(requestId, 'confirm'); return OK },
    'peers.refuse': ({ requestId }, connection) => { if (connection.peer) throw new Rejection('not-allowed', '该方法不在跨机白名单内'); guardPeerCall(connection, 'peers.refuse'); peerService().refuse({ requestId }); pairPusher?.(requestId, 'refuse'); return OK },
    // The bridge on this node's machine tells core about an inbound pairing request the other node
    // dialed in with (design-T9b §3.3): core holds the record for this node's owner to confirm or
    // refuse. Local-only — the bridge reaches it over loopback, never over a peer channel.
    'peers.answer': (request) => peerService().answerRequest(request),
    'peers.setBridgePath': ({ id, path }) => peerService().setBridgePath(id, path),
    'peers.setCallbackTarget': ({ id, target }) => peerService().setCallbackTarget(id, target),
    // This node's cross-host audit trail (FR-10): the node-activity page reads it by kind, peer or
    // time; the export hands over everything held. Local-only — never a PEER_METHOD, never a phone.
    'peers.audit': ({ kind, peerId, since }) => peerService().auditList({ kind, peerId, since }),
    'peers.auditExport': () => peerService().auditExport(),
    // FR-03/HC-02: the remote node's declared project paths, read over the peer whitelist's
    // `projects.list`. Paths only — never the initiator's own checkout, never credentials.
    'peers.projects': async ({ peerId }) => {
      if (!peerProjects) throw new Rejection('channel-unavailable', '节点通道不可用')
      return peerProjects(peerId)
    },
    'peers.workRoot': () => peerProjectStore ? peerProjectStore.workRootConfig() : { workRoot: null, allowedRepoUrls: [] },
    'peers.setWorkRoot': async ({ workRoot, allowedRepoUrls }) => {
      if (!peerProjectStore) throw new Rejection('channel-unavailable', '节点通道不可用')
      const root = workRoot === null ? null : validateWorkRoot(workRoot, antumiHome())
      const urls = allowedRepoUrls.map((url) => validateRepoUrl(url))
      return peerProjectStore.setWorkRoot(root, urls)
    },
    'peers.declaredProjects': () => peerProjectStore ? [...peerProjectStore.explicitPaths()] : [],
    'peers.setDeclaredProjects': async ({ paths }) => {
      if (!peerProjectStore) throw new Rejection('channel-unavailable', '节点通道不可用')
      return peerProjectStore.set(paths)
    },
    'peers.declaredRepos': () => peerProjectStore ? peerProjectStore.declaredRepos().map((repo) => ({ ...repo, ready: peerRepoReady(repo.path) })) : [],
    'peers.addDeclaredRepo': async ({ repoUrl, path: workDir }) => {
      if (!peerProjectStore) throw new Rejection('channel-unavailable', '节点通道不可用')
      const repo = { repoUrl: validateRepoUrl(repoUrl), path: validateWorkDir(workDir, antumiHome()) }
      const repos = await peerProjectStore.addRepo(repo)
      // Clone right away so the path is ready before the first dispatch. A clone failure leaves
      // the declaration in place so the operator can retry or the next dispatch can clone it.
      await prepareDeclared(repo)
      return peerProjectStore.declaredRepos().map((item) => ({ ...item, ready: peerRepoReady(item.path) }))
    },
    'peers.removeDeclaredRepo': async ({ path }) => {
      if (!peerProjectStore) throw new Rejection('channel-unavailable', '节点通道不可用')
      // Removing a declaration never deletes the local checkout.
      return (await peerProjectStore.removeRepo(path)).map((item) => ({ ...item, ready: peerRepoReady(item.path) }))
    },
    'peers.prepareDeclaredRepo': async ({ path }) => {
      if (!peerProjectStore) throw new Rejection('channel-unavailable', '节点通道不可用')
      const repo = peerProjectStore.repoFor(path)
      if (!repo) throw new Rejection('project-missing', '该声明不存在')
      await prepareDeclared(repo)
      return OK
    },
    // FR-03: the remote node's agent CLIs, read over the peer whitelist's `system.environment`.
    // Inventory only — what runs there; never credentials or configuration.
    'peers.environment': async ({ peerId }) => {
      if (!peerEnvironment) throw new Rejection('channel-unavailable', '节点通道不可用')
      return peerEnvironment(peerId)
    },
    // Cross-host work (feature federated-squads, FR-03/FR-05/FR-06). The leader dispatches a
    // member's work to the node it is on; the executor takes it under its ref, once. Every call
    // passes the guard first (FR-07/FR-10): the per-minute ceiling, the replay check and the
    // node-id check bite on the wire, and every refusal rides into the audit trail. The executor
    // then holds the work to its own node before it takes it (FR-03): the peer is paired, the agent
    // and the repository exist here, and the ref has not been taken already.
    'remoteWorks.dispatch': async (fields, connection) => {
      guardPeerCall(connection, 'remoteWorks.dispatch', fields)
      if (connection.peer && fields.peerId !== connection.peer.peerId) throw new Rejection('not-allowed', '该工作不属于此节点')
      // A replay whose ref (or id) already settled is answered from that record, before any
      // executor check: idempotence never depends on the repository's current state, and the
      // settled record is returned instead of being overwritten by a new running one (FR-10).
      // An open record still falls through to the checks and take below, whose idempotent
      // redispatch is also how a work recorded before a crash regains its session.
      const replayed = (fields.workId ? remoteWorkService().find(fields.workId) : null)
        ?? remoteWorkService().forRef(fields.squadRunId, fields.ref)
      if (replayed && !remoteWorkOpen(replayed)) {
        if (fields.workId && replayed.id !== fields.workId) throw new Rejection('replay-refused', '工作 id 与 ref 不匹配')
        if (replayed.peerId !== fields.peerId) throw new Rejection('not-allowed', '该工作不属于此节点')
        return replayed
      }
      // The executor's own checks before it takes the work (FR-03/HC-02). A refusal settles the work
      // with the protocol's reason; the initiator marks it failed and the leader may reassign. The
      // projects this node declares via projects.list are the only paths it accepts (HC-02).
      const paths = await declaredProjects()
      let selected = fields.repoPath ?? (paths.length === 1 ? paths[0] : undefined)
      if (!selected && fields.repoUrl) {
        // 方案 A: a dispatch that named a Git URL instead of an absolute path prepares the checkout
        // under this node's work root before validation. Its path and URL never ride in a refusal.
        try { selected = await prepareFromInitiator(fields) }
        catch { throw new Rejection('project-missing', '指定的仓库在本节点不存在') }
      }
      // prepareFromInitiator has already persisted the derived path, so it joins the declared set
      // without a second scan of recent projects.
      const declared = selected && !paths.includes(selected) ? [...paths, selected] : paths
      const binding = selected ? peerProjectStore?.repoFor(selected) : undefined
      if (binding && fields.repoUrl && binding.repoUrl !== fields.repoUrl) {
        throw new Rejection('project-missing', '指定的仓库在本节点不存在')
      }
      if (binding && !peerRepoReady(binding.path)) {
        // A Git-backed declaration is created and cloned on first use (or after a failed attempt).
        // Its path and URL never appear in the refusal sent back to the peer (FR-07).
        try { await prepareDeclared(binding) }
        catch { throw new Rejection('project-missing', '指定的仓库在本节点不存在') }
      }
      const repoPath = checkRemoteDispatch(fields, {
        peerPaired: peerService().list().some((peer) => peer.id === fields.peerId && peer.status !== 'revoked'),
        // The agent's existence is the executor's own check (FR-03): it knows what runs on this node.
        // The handler passes true here so the executor's check — not this one — refuses a missing agent.
        agentExists: true,
        repoExists: selected === undefined || existsSync(selected),
        repoIsGit: selected === undefined || await isGitCheckout(selected),
        declaredProjects: declared,
        repoClean: selected === undefined || !existsSync(selected) || !await isGitCheckout(selected) ? undefined : (await uncommitted(selected)) === 0
      })
      // A dispatch that omitted repoPath and met one declared project uses the inferred path from
      // here on, so the session, branch and git facts all agree (HC-02).
      const resolved = repoPath && repoPath !== fields.repoPath ? { ...fields, repoPath } : fields
      // The work is recorded first, so the executor's session has a work to ride back to (FR-03).
      // A dispatch the work service holds (a ref already taken) returns that work, never a second.
      const work = remoteWorkService().dispatch(resolved)
      if (!remoteExecutor) return work
      // Then the executor takes it under its ref and builds the session that runs it here (FR-03),
      // creating its own branch from the current HEAD (FR-05/HC-01).
      // A refusal from the executor — no agent named, the agent not runnable here, or a capacity
      // queue that timed out — settles the work failed with the protocol's reason (FR-03/FR-07).
      // Capacity itself is not a refusal: take() waits in the executor's queue (D8③).
      try {
        await remoteExecutor.take(resolved, work.id)
        remoteExecutor.tie(fields.squadRunId, fields.ref, work.id)
      } catch (error) {
        if (error instanceof Rejection) {
          // The owner cancelled this work while it still waited for capacity: it ends cancelled,
          // never failed with a reason outside the protocol's enum, and the caller gets that record.
          if (error.reason === 'cancelled') {
            try { return remoteWorkService().cancel(work.id) } catch { return remoteWorkService().get(work.id) }
          }
          // Any other refusal is mapped into the protocol's failure enum; a reason outside it
          // would fail RemoteWork parsing and leave the work stuck in running.
          remoteWorkService().fail(work.id, { reason: remoteWorkFailureOf(error.reason), detail: error.message })
          throw error
        }
        // An unexpected executor failure still settles the work, so it never hangs in running.
        remoteWorkService().fail(work.id, { reason: 'agent-failed', detail: '远端执行失败' })
        throw error
      }
      return work
    },
    'remoteWorks.prepareRepo': async (fields, connection) => {
      guardPeerCall(connection, 'remoteWorks.prepareRepo')
      if (connection.peer && fields.peerId !== connection.peer.peerId) throw new Rejection('not-allowed', '该工作不属于此节点')
      if (!peerService().list().some((peer) => peer.id === fields.peerId && peer.status !== 'revoked')) {
        throw new Rejection('not-allowed', '节点未配对')
      }
      return prepareFromInitiator(fields)
    },
    'remoteWorks.list': ({ squadRunId }, connection) => {
      guardPeerCall(connection, 'remoteWorks.list')
      const works = remoteWorkService().list(squadRunId)
      // A paired node only ever sees the works of its own pairing (FR-07/FR-10).
      return connection.peer ? works.filter((work) => work.peerId === connection.peer?.peerId) : works
    },
    'remoteWorks.query': ({ ref }, connection) => {
      guardPeerCall(connection, 'remoteWorks.query', { ref })
      const held = remoteWorkService().list().find((work) => work.ref === ref)
      if (!held) throw new Rejection('work-not-found', '这项工作不存在')
      assertPeerWork(connection, held.id)
      return held
    },
    'remoteWorks.retry': async ({ id }, connection) => {
      guardPeerCall(connection, 'remoteWorks.retry')
      const retry = remoteWorkService().retry(id)
      // A new ref alone is not enough: the executor has to hear about it. Reuse the cross-host
      // forwarder, whose query misses the new ref and whose dispatch takes a fresh session (FR-06).
      // Without a forwarder the local record still moves, as before channel hubs existed.
      if (forward && retry.state === 'running') {
        try {
          await forward(retry.peerId, {
            squadRunId: retry.squadRunId, memberId: retry.memberId, peerId: retry.peerId,
            workId: retry.id, ref: retry.ref, instruction: retry.instruction, capability: retry.capability,
            agent: retry.agent, repoPath: retry.repoPath ?? undefined,
            permissionMode: retry.permissionMode, model: retry.model, modelProvider: retry.modelProvider,
            effort: retry.effort, memberName: retry.memberName
          })
        } catch (error) {
          const transient = peerChannelTransient(error)
          // A channel that could not be opened leaves the retry queued for the sweep; a refusal
          // settles it failed with the protocol's reason instead of leaving it running.
          if (transient) return remoteWorkService().requeue(retry.id)
          if (error instanceof Rejection) {
            remoteWorkService().fail(retry.id, { reason: remoteWorkFailureOf(error.reason), detail: error.message })
          } else {
            remoteWorkService().fail(retry.id, { reason: 'agent-failed', detail: '远端执行失败' })
          }
          throw error
        }
      }
      return retry
    },
    'remoteWorks.cancel': async ({ id }, connection) => {
      guardPeerCall(connection, 'remoteWorks.cancel')
      assertPeerWork(connection, id)
      if (connection.peer) {
        // Executor side: interrupt the session this work rides on before settling its local copy
        // (FR-06), so a late turn cannot keep writing to the remote branch. The git facts read
        // before stopping ride on the cancelled record and back to the initiator (FR-05).
        let git: GitFacts | null = null
        if (remoteExecutor) {
          try {
            git = await remoteExecutor.stopByWork(id)
          } catch (error) {
            // A work still waiting for capacity has no session to stop: it is simply cancelled.
            if (!(error instanceof Rejection && error.reason === 'cancelled')) throw error
          }
        }
        const held = remoteWorkService().get(id)
        return held.state === 'cancelled' ? held : remoteWorkService().cancel(id, git)
      }
      // Initiator side: carry the cancel to the executor first, so a failed channel leaves the
      // local work open and retryable rather than claiming a cancellation that never reached it.
      if (cancelPusher) await cancelPusher(remoteWorkService().get(id).peerId, id)
      return remoteWorkService().cancel(id)
    },
    // The executor's human refusing a dispatch or stopping this node's session (FR-06/HC-04).
    // Local only — a paired node never gets this method on the wire. The settled result rides back
    // to the initiator through refuseRemoteWork, using the same callback channel as a normal result.
    'remoteWorks.refuse': async ({ id, reason }, connection) => {
      if (connection.peer) throw new Rejection('not-allowed', '该方法不在跨机白名单内')
      const settled = remoteWorkService().refuse(id, reason)
      await refuseRemoteWork?.(settled, reason)
      return settled
    },
    // The leader's word back into a delivered work's session (FR-05/HC-03). On the initiator, the
    // channel pushes the word first so a failed push leaves the delivered work untouched; on the
    // executor, the session resumes and its local record reopens with a controlled forward move.
    'remoteWorks.sendBack': async ({ id, text }, connection) => {
      guardPeerCall(connection, 'remoteWorks.sendBack')
      assertPeerWork(connection, id)
      if (connection.peer) {
        if (remoteExecutor) await remoteExecutor.resumeByWork(id, text)
        return remoteWorkService().reopen(id)
      }
      // Check the local work before dialing the executor: a word pushed for a work that is not
      // delivered would wake the remote session and then fail locally, leaving the two sides apart.
      const work = remoteWorkService().get(id)
      if (work.state !== 'delivered') throw new Rejection('not-delivered', '只有待验收的远端工作可以打回')
      if (sendBackPusher) {
        try {
          await sendBackPusher(work.peerId, id, text)
        } catch (error) {
          // The executor's session is gone: record the work as unable to continue (FR-05) and tell
          // the leader why, rather than leaving it delivered with nowhere for the word to go.
          if (error instanceof Rejection && error.reason === 'session-gone') {
            remoteWorkService().sendBack(id, text, { sessionGone: true })
          }
          throw error
        }
      }
      return remoteWorkService().sendBack(id, text)
    },
    'remoteWorks.deliverResult': (result, connection) => {
      guardPeerCall(connection, 'remoteWorks.deliverResult')
      assertPeerWork(connection, result.workId)
      const work = remoteWorkService().deliverResult(result)
      if (connection.peer) onRemoteResult?.(work, result)
      return work
    },
    // The executor tells the initiator its member is waiting on its own owner, or that the owner
    // forwarded a question to the initiator (FR-04/D8①). The initiator answers back over the same
    // allowlist; approvals are never forwarded or answered from the initiator side.
    'remoteWorks.waiting': async (update, connection) => {
      guardPeerCall(connection, 'remoteWorks.waiting')
      assertPeerWork(connection, update.workId)
      await waitHooks?.onWaitUpdate?.(update, connection)
      return OK
    },
    'remoteWorks.answerQuestion': async (answer, connection) => {
      guardPeerCall(connection, 'remoteWorks.answerQuestion')
      assertPeerWork(connection, answer.workId)
      await waitHooks?.onQuestionAnswer?.(answer, connection)
      return OK
    },
    'remoteWorks.stopWaiting': ({ id }) => remoteWorkService().stopWaiting(id),
    'remoteWaits.list': () => waitHooks?.waits?.list() ?? [],
    'remoteWaits.seen': ({ workId }) => {
      if (!waitHooks?.waits) throw new Rejection('remote-waits-unavailable')
      return waitHooks.waits.seen(workId)
    },
    'remoteWaits.handle': async ({ workId, decision, message }) => {
      if (!waitHooks?.waits) throw new Rejection('remote-waits-unavailable')
      const wait = waitHooks.waits.waiting(workId)
      if (!wait) throw new Rejection('not-waiting', '这项工作没有在等待')
      if (wait.side === 'initiator') throw new Rejection('not-allowed', '转交发起方的提问应由发起方回答')
      if (wait.kind === 'question' && !message?.trim()) throw new Rejection('answer-required', '请填写回答')
      if (waitHooks.promptAnswer) {
        await waitHooks.promptAnswer(workId, {
          kind: wait.kind,
          decision: wait.kind === 'approval' ? (decision ?? 'deny') : 'allow',
          ...(message !== undefined ? { message } : {})
        })
      }
      return waitHooks.waits.handle(workId)
    },
    'remoteWaits.forward': ({ workId }) => {
      if (!waitHooks?.waits) throw new Rejection('remote-waits-unavailable')
      return waitHooks.waits.forward(workId)
    },
    'remoteWaits.answer': async ({ workId, text }) => {
      if (!waitHooks?.waits) throw new Rejection('remote-waits-unavailable')
      const wait = waitHooks.waits.waiting(workId)
      if (!wait || wait.side !== 'initiator') throw new Rejection('not-forwarded', '这项提问没有转交到发起方')
      const work = remoteWorkService().get(workId)
      if (waitHooks.questionAnswerPusher) {
        await waitHooks.questionAnswerPusher(work.peerId, { workId, ...(wait.requestId ? { requestId: wait.requestId } : {}), text })
      }
      return waitHooks.waits.answer(workId)
    },
    'remoteSettings.get': () => waitHooks?.settings?.get() ?? { waitMode: 'wait', approvalWaitTimeoutMs: DEFAULT_APPROVAL_WAIT_MS, queueTimeoutMs: DEFAULT_QUEUE_TIMEOUT_MS, unreachableToleranceMs: DEFAULT_UNREACHABLE_TOLERANCE_MS, peerRateLimit: PEER_RATE_LIMIT },
    'remoteSettings.save': (patch) => {
      if (!waitHooks?.settings) throw new Rejection('remote-settings-unavailable')
      return waitHooks.settings.save(patch)
    },
    // Team sync (feature federated-squads, FR-09): only the origin node may push its team
    // definition, so a paired node cannot overwrite a read-only copy with a team attributed to
    // another node. The push is a cross-host call, so it passes the guard first (FR-07/FR-10).
    'teamSync.push': (team, connection) => {
      guardPeerCall(connection, 'teamSync.push')
      if (connection.peer && team.originPeerId !== connection.peer.nodeId) {
        throw new Rejection('not-allowed', '该团队副本不属于此节点')
      }
      return teamSyncService().push(team, { localPeerId: connection.peer?.peerId })
    },
    // FR-09/MC-04: drop a read-only copy on archive, member removal or revoked trust. Only the
    // origin node's peer may order a copy with its originPeerId removed.
    'teamSync.remove': ({ squadId, version }, connection) => {
      guardPeerCall(connection, 'teamSync.remove')
      if (connection.peer) {
        const held = teamSyncService().get(squadId)
        if (held && held.team.originPeerId !== connection.peer.nodeId) throw new Rejection('not-allowed', '该团队副本不属于此节点')
      }
      teamSyncService().remove(squadId, version, connection.peer?.peerId ?? null)
      return OK
    },
    // FR-09/D7: the executor's owner edited role/SOP on their own node. Only the callback side may
    // send it, and main checks the member belongs to the peer that sent it.
    'teamSync.ownerRoleSync': (fields, connection) => {
      guardPeerCall(connection, 'teamSync.ownerRoleSync')
      if (!connection.peer) throw new Rejection('not-allowed', '该请求不属于跨机通道')
      onOwnerRoleSync?.(fields, connection.peer.peerId)
      return OK
    },
    'teamSync.list': () => teamSyncService().list(),
    'teamSync.permissions': () => teamSyncService().listPermissions(),
    'teamSync.setRemoteEdit': ({ memberId, peerId, agentId, allow }) => {
      const squad = squads?.list().find((item) => item.members.some((member) => member.id === memberId && member.nodeId === peerId))
      if (!squad) throw new Rejection('not-allowed', '该成员不在此节点的团队中')
      teamSyncService().setRemoteEditPermission(memberId, peerId, agentId, allow)
      onRemoteEditChanged?.(memberId)
      return OK
    },
    'webhooks.list': () => webhookService().list(),
    'webhooks.save': async (input) => { await webhookService().save(input); return OK },
    'webhooks.delete': async ({ id }) => { await webhookService().delete(id); return OK },
    'webhooks.resume': async ({ id }) => { await webhookService().resume(id); return OK },
    'webhooks.test': ({ id }) => webhookService().test(id),
    'web.status': () => webService().status(),
    'web.setEnabled': ({ enabled }) => webService().setEnabled(enabled),
    'web.setPort': ({ port }) => webService().setPort(port),
    'web.setOrigins': ({ origins }) => webService().setOrigins(origins),
    'web.setLanProxy': ({ enabled }) => webService().setLanProxy(enabled),
    'web.beginSignIn': () => webService().beginSignIn(),
    'web.scanRequest': ({ code }) => webService().scanRequest(code),
    'web.answerScan': async ({ code, allow }, connection) => {
      const phone = connection.mobile?.deviceId
      await webService().answerScan(code, allow, phone ? mobileService().deviceName(phone) : undefined)
      return OK
    },
    'web.revoke': ({ deviceId }, connection) => webService().revoke(deviceId, connection),
    'web.provideFiles': ({ path }) => webService().provideFiles(path),
    'devices.status': () => deviceService().status(),
    'devices.setEnabled': ({ enabled }) => deviceService().setEnabled(enabled),
    'devices.setSettings': (change) => deviceService().setSettings(change),
    'devices.refresh': () => deviceService().refresh(),
    'devices.download': ({ platform }) => deviceService().download(platform),
    'devices.open': ({ id }) => deviceService().open(id),
    'devices.shutdown': ({ id }) => deviceService().shutdown(id),
    'devices.act': ({ conversationId, id, action }) => {
      if (conversations.get(conversationId).archivedAt != null) throw new Rejection('conversation-archived', '对话已归档')
      return deviceService().act(conversationId, id, action)
    },
    'mobile.status': () => mobileService().status(),
    'mobile.setEnabled': ({ enabled }) => mobileService().setEnabled(enabled),
    'mobile.setPort': ({ port }) => mobileService().setPort(port),
    'mobile.setPushUrl': ({ url }) => mobileService().setPushUrl(url),
    'mobile.setProjectRoot': ({ path }) => mobileService().setProjectRoot(path),
    'mobile.projectFolders': ({ path }) => mobileService().projectFolders(path),
    'mobile.setExtraHosts': ({ hosts }) => mobileService().setExtraHosts(hosts),
    'mobile.setRelay': ({ server, port, bandwidth }) => mobileService().setRelay(server, port, bandwidth ?? null),
    'mobile.removeRelay': () => mobileService().removeRelay(),
    'mobile.relaySetup': () => mobileService().relaySetup(),
    'mobile.setBridge': ({ address, token, code }) => mobileService().setBridge(address, { ...(token ? { token } : {}), ...(code ? { code } : {}) }),
    'mobile.removeBridge': () => mobileService().removeBridge(),
    'mobile.setBridgeNodes': ({ enabled }) => mobileService().setBridgeNodes(enabled),
    'mobile.bridgeInstallScript': () => mobileService().bridgeInstallScript(),
    'mobile.beginPairing': () => mobileService().beginPairing(),
    'mobile.cancelPairing': () => mobileService().cancelPairing(),
    'mobile.confirmPairing': ({ pairingId, access }) => mobileService().confirmPairing(pairingId, access),
    'mobile.setAccess': ({ deviceId, access }) => mobileService().setAccess(deviceId, access),
    'mobile.revoke': ({ deviceId }, connection) => mobileService().revoke(deviceId, connection),
    'mobile.pushKey': (_params, connection) => mobileService().pushKey(connection),
    'mobile.setPush': ({ subscription }, connection) => { mobileService().setPush(connection, subscription); return OK },
    'mobile.setOfflineAlerts': (preferences, connection) => mobileService().setOfflineAlerts(connection, preferences),
    'mobile.chatDefaults': () => {
      const current = chatSettings.current()
      return { defaultPermissionMode: current.defaultPermissionMode, projectColors: current.projectColors, disabledAgents: current.disabledAgents }
    },
    'files.resolve': ({ conversationId, roots, path }) => files.resolve(fileScope(conversationId, roots), path),
    'files.read': ({ conversationId, roots, path }) => files.read(fileScope(conversationId, roots), path),
    'visualizations.read': ({ conversationId, stageId, path }) => {
      const roots = previewProjects(conversationId)
      const stage = conversations.stages(conversationId).find((each) => each.id === stageId)
      if (!stage || agentDescriptor(stage.agent).inlineVisualizations !== 'codex') throw new Rejection('visualization-unsupported')
      return readCodexVisualization(codexScope(stage, roots), path, [conversations.previewRoot(conversationId)], previews.granted(conversationId, path))
    },
    'previews.directory': async ({ conversationId }) => ({ path: await conversations.previewDirectory(conversationId) }),
    'previews.check': ({ conversationId, path }) => previews.check(conversationId, path),
    'previews.grant': async ({ conversationId, path }) => { await previews.grant(conversationId, path); return OK },
    'previews.read': async ({ conversationId, path, resource }) => {
      const bytes = await previews.read(conversationId, path, resource)
      return bytes ? { data: bytes.toString('base64') } : null
    },
    'mobile.openPreview': (ref, connection) => mobilePreviews.open(connection, ref),
    'mobile.readPreview': ({ id, offset, length }, connection) => ({ data: mobilePreviews.read(connection, id, offset, length).toString('base64') }),
    'files.readBytes': ({ conversationId, roots, path, offset, length }) => files.readBytes(fileScope(conversationId, roots), path, offset, length),
    'files.list': ({ conversationId, roots, path }) => files.list(fileScope(conversationId, roots), path),
    'files.write': ({ conversationId, roots, path, text, expectedMtimeMs }) => files.write(fileScope(conversationId, roots), path, text, expectedMtimeMs),
    'system.backendAutostart': () => autostart.status(),
    'system.setBackendAutostart': ({ enabled }) => autostart.set(enabled),
    'system.awakeStatus': () => awake.status(),
    'system.setAwakeMode': ({ mode }) => awake.setMode(mode),
    'system.agentProxyStatus': ({ refresh }) => { if (!agentProxy) throw new Rejection('agent-proxy-unavailable'); return agentProxy.status(refresh) },
    'system.testAgentProxy': (params) => { if (!agentProxy) throw new Rejection('agent-proxy-unavailable'); return agentProxy.test(params) },
    'system.chatSettings': () => chatSettings.current(),
    'system.setChatSettings': (patch) => chatSettings.update(patch),
    'knowledge.vaults': () => readObsidianVaults(),
    'knowledge.inspect': ({ path }) => inspectKnowledgeFolder(path),
    'skills.list': () => [...skillsLibrary().list()],
    'skills.recommended': () => [...skillsLibrary().recommended()],
    'skills.local': () => localSkillFolders(),
    'skills.search': ({ query }) => { skillsLibrary(); return searchSkills(query) },
    'skills.install': ({ url }) => skillsLibrary().install(url),
    'skills.importFolder': ({ path }) => skillsLibrary().importFolder(path),
    'skills.setActivation': ({ id, activation }) => skillsLibrary().setActivation(id, activation),
    'skills.readme': async ({ id }) => ({ text: await skillsLibrary().readme(id) }),
    'skills.checkUpdate': ({ id }) => skillsLibrary().checkUpdate(id),
    'skills.update': ({ id, commit, allowUnavailable }) => skillsLibrary().update(id, commit, allowUnavailable),
    'skills.rollback': ({ id }) => skillsLibrary().rollback(id),
    'skills.remove': async ({ id }) => { await skillsLibrary().remove(id); return OK },
    // The conversation asks its own agent for a skill and the user saves it (feature skills-learned):
    // the fixed prompt, never a memory review, and the text stays the user's to check before saving.
    'skills.summarizeConversation': async ({ id }) => {
      notChannel(id)
      const library = skillsLibrary()
      const conversation = conversations.get(id)
      if (conversation.helperOf) throw new Rejection('skills-summarize-unavailable', '小助手会话不能总结成技能')
      const prompt = learnedSkillPrompt(library.learnedSkills())
      // Goes on as the user would: an agent's own run is taken over, a stopped conversation starts, and a running
      // one takes it in the queue. reviews.userSaid never sees this fixed ask.
      return userSent(id, async () => {
        profiles?.guardUser(id, true)
        squads?.guardUser(id, true)
        sources.automatic?.userResuming(id)
        await conversations.continue(id, undefined, undefined, false, true)
        await conversations.send(id, prompt, [], true, false, undefined, undefined, true)
        return OK
      })
    },
    'skills.learnedContext': async ({ id, name }) => {
      conversations.get(id)
      const outside = memories?.outsideConversation(id) ?? false
      const existing = name ? await skillsLibrary().learnedByName(name) : null
      return { outside, existing }
    },
    'skills.readLearned': async ({ id }) => ({ text: await skillsLibrary().readLearned(id) }),
    'skills.saveLearned': async ({ text, conversationId, id }) => {
      if (conversationId !== undefined) conversations.get(conversationId)
      return skillsLibrary().saveLearned({ text, ...(conversationId !== undefined ? { conversationId } : {}), ...(id !== undefined ? { id } : {}) })
    },
    'mcpServers.list': () => [...mcpServerStore().list()],
    'mcpServers.save': (input) => mcpServerStore().save(input),
    'mcpServers.setEnabled': ({ name, enabled }) => mcpServerStore().setEnabled(name, enabled),
    'mcpServers.remove': async ({ name }) => { await mcpServerStore().remove(name); return OK },
    'mcpServers.probe': ({ name }) => pluginParts?.tools?.probe(name) ?? mcpServerStore().probe(name),
    'mcpServers.signIn': ({ name }) => mcpServerStore().signIn(name),
    'mcpServers.signInState': ({ name }) => mcpServerStore().signInState(name),
    'mcpServers.signOut': async ({ name }) => { await mcpServerStore().signOut(name); return OK },
    'mcpServers.importable': () => mcpServerStore().importable(),
    'mcpServers.import': ({ items, agents }) => mcpServerStore().import(items, agents),
    'sessionImports.list': async () => ({ sessions: await imports().list(), warnings: imports().diagnostics() }),
    'workbenchImports.detect': () => workbenchImports().detect(),
    'workbenchImports.preview': ({ id }) => workbenchImports().preview(id),
    'workbenchImports.import': ({ id, projects: paths, setups }) => workbenchImports().import(id, paths, setups),
    'sessionImports.import': async ({ sessions }) => ({ conversations: await imports().import(sessions) }),
    'modelProviders.previewCcSwitch': ({ directory }) => ccSwitchImporter().preview(directory),
    'modelProviders.importCcSwitch': ({ token, ids }) => ccSwitchImporter().import(token, ids),
    'modelProviders.list': (_, connection) => modelProvidersFor(connection, modelProviderStore().list()),
    'modelProviders.save': (input) => modelProviderStore().save(input),
    'modelProviders.remove': async ({ id }) => { await modelProviderStore().remove(id); return OK },
    'modelProviders.probe': ({ id }) => modelProviderStore().probe(id),
    'modelProviders.fetchModels': (query) => modelProviderStore().fetchModels(query),
    'config.export': ({ categories }) => transferService().export(categories),
    'config.previewImport': ({ content, pathMappings }) => transferService().preview(content, { pathMappings }),
    'config.import': (request) => transferService().import(request),
    'modelProviders.refreshQuota': ({ id }) => modelProviderStore().refreshQuota(id),
    'accounts.list': () => accountStore().list(),
    'mobile.accounts': () => mobileAccounts(accountStore().list()),
    'accounts.add': ({ agent, label, key, site, browserEdition }) => accountStore().add(agent, label, key, site, browserEdition),
    'accounts.setKey': ({ agent, id, key }) => accountStore().setKey(agent, id, key),
    'accounts.setCredits': ({ agent, id, credits }) => accountStore().setCredits(agent, id, credits),
    'workbuddy.imageModels': ({ conversationId }) => drawing.models(conversationId),
    'workbuddy.drawImage': (request) => drawing.draw(request),
    'workbuddy.plugins': async () => ({ plugins: await workbuddyPluginStore().list() }),
    'workbuddy.installPlugin': ({ id }) => workbuddyPluginStore().install(id),
    'workbuddy.uninstallPlugin': async ({ id }) => { await workbuddyPluginStore().uninstall(id); return OK },
    'workbuddy.videoModels': ({ conversationId }) => filming.models(conversationId),
    'workbuddy.startVideo': (request) => filming.start(request),
    'workbuddy.followVideo': (request) => filming.follow(request),
    'accounts.beginBrowserSignIn': ({ agent, id }) => accountStore().beginBrowserSignIn(agent, id),
    'accounts.browserSignInState': async ({ agent, id }) => accountStore().browserSignInState(agent, id),
    'accounts.clearCredits': ({ agent, id }) => accountStore().clearCredits(agent, id),
    'accounts.setCheckin': ({ agent, id, checkin }) => accountStore().setCheckin(agent, id, checkin),
    'accounts.setCheckinEnabled': ({ agent, enabled }) => accountStore().setCheckinEnabled(agent, enabled),
    'accounts.checkinStatus': ({ agent, id }) => accountStore().checkinStatus(agent, id),
    'accounts.nativeCheckinStatus': ({ agent }) => readNativeCheckinStatus(agent),
    'accounts.claimCheckin': async ({ agent, id }) => {
      const result = await accountStore().claimCheckin(agent, id)
      // Refresh the balance before replying so both readings update together.
      if (result.outcome === 'claimed' || result.outcome === 'already-claimed') await usage.readAccount(agent, id)
      return result
    },
    'accounts.login': ({ agent, id }) => accountStore().login(agent, id),
    'accounts.signInLink': async ({ agent, id }) => {
      const terminal = accountStore().loginTerminal(agent, id)
      return { url: terminal ? await terminals.firstWebAddress(terminal) : null }
    },
    'accounts.rename': ({ agent, id, label }) => accountStore().rename(agent, id, label),
    'accounts.remove': async ({ agent, id }) => { await accountStore().remove(agent, id); return OK },
    'accounts.signOut': ({ agent, id }) => accountStore().signOut(agent, id),
    'accounts.activate': async ({ agent, id }) => {
      const accounts = await accountStore().activate(agent, id)
      conversations.invalidateCli(agent)
      return accounts
    },
    'accounts.setAutoSwitch': ({ autoSwitch }) => accountStore().setAutoSwitch(autoSwitch),
    'debug.wire': ({ id, stageId, before }) => {
      const known = new Map(conversations.stages(id).map((stage) => [stage.id, stage]))
      const stages = wire.stages(id)
        .map((found) => {
          const stage = known.get(found.stageId)
          return {
            stageId: found.stageId,
            agent: stage?.agent ?? null,
            startedAt: stage?.startedAt ?? found.createdAt,
            endedAt: stage ? stage.endedAt : null,
            bytes: found.bytes,
            file: wire.file(id, found.stageId)
          }
        })
        .sort((a, b) => b.startedAt - a.startedAt)
      const shown = stages.find((stage) => stage.stageId === stageId) ?? stages[0]
      if (!shown) return { stages, stageId: null, entries: [], before: null }
      return { stages, stageId: shown.stageId, ...wire.page(id, shown.stageId, before) }
    },
    'debug.watchWire': ({ id }, connection) => {
      conversations.get(id)
      connection.wiring.add(id)
      return OK
    },
    'debug.unwatchWire': ({ id }, connection) => { connection.wiring.delete(id); return OK },
    'debug.wireUsage': () => wire.usage(),
    'debug.clearWire': () => wire.clear(),
    'system.agentCliStatus': ({ agent, refresh }) => maintenance().list(agent, refresh),
    'system.upgradeAgentCli': ({ agent }) => maintenance().upgrade(agent),
    'system.cancelAgentCliUpgrade': ({ agent }) => maintenance().cancel(agent),
    'system.environment': ({ refresh }, connection) => { guardPeerCall(connection, 'system.environment'); return environment.check(refresh ?? false) },
    'system.installAgentCli': ({ agent }) => cliInstaller.install(agent),
    'tasks.list': ({ status }, connection) => service.list(status).filter((task) => readsTask(connection, task)),
    'tasks.get': ({ id }, connection) => {
      const task = service.get(id)
      if (!readsTask(connection, task)) throw new Rejection('agent-client-unsupported', '请更新客户端后查看此任务')
      return task
    },
    'tasks.create': (params, connection) => {
      // A squad is set up on the computer, with the agent profiles it runs.
      if (connection.mobile && params.squadId) throw new Rejection('mobile-not-allowed', 'squads are set up on the computer')
      requireRecentForPhone(connection, params.repos ?? [])
      return service.createTask(params)
    },
    'tasks.update': (params) => userTask(params.id, () => service.update(params)),
    'tasks.startOptions': ({ id }) => service.startOptions(id),
    'tasks.move': ({ id, status }) => userActs.move(id, status),
    'tasks.redo': ({ id, reason }) => userTask(id, () => service.redo(id, reason)),
    'tasks.cancel': ({ id, reason }) => userTask(id, () => service.cancel(id, reason)),
    'tasks.reopen': ({ id }) => userTask(id, () => service.reopen(id)),
    'tasks.start': ({ id, allowBypass, unattended, ...options }) => userActs.start(id, allowBypass, { ...options, recall: true }, unattended ? chatSettings.current().unattendedMode : undefined),
    // Going on by hand in a task's chat is the user acting there, as in a free conversation.
    'tasks.resumeChat': ({ id, allowBypass }, connection) => resumeTaskChat(id, allowBypass, Boolean(connection.mobile)),
    'tasks.submit': ({ id }) => userTask(id, () => service.submitChecked(id)),
    'tasks.handoff': async ({ id, agent, note, allowBypass, permissionMode, model, effort, references, images, modelProvider, serviceTier, account }) => {
      const { conversationId } = service.get(id)
      const said = await withAsked(conversationId ? additions.remembered(conversationId, note, undefined, references) : null, note, references)
      return service.handoff(id, agent, said.text, allowBypass, { permissionMode, model, effort, references: said.references, images, modelProvider, serviceTier, account })
    },
    'tasks.savePlan': ({ id, stageId, requestId }) => service.savePlan(id, stageId, requestId),
    'tasks.delete': async ({ id }) => {
      await service.delete(id)
      return OK
    },
    'tasks.addImages': ({ id, images }) => service.addImages(id, images),
    'tasks.updateImage': ({ id, attachmentId, name }) => service.updateImage(id, attachmentId, name),
    'tasks.removeImage': ({ id, attachmentId }) => service.removeImage(id, attachmentId),
    'tasks.branches': ({ id }) => service.branches(id),
    'tasks.changes': ({ id }) => service.changes(id),
    'tasks.diff': ({ id, repo, file }) => service.diff(id, repo, file),
    'conversations.list': ({ includeTasks, includeSquads, includeDelegates, includeWaitingMembers }, connection) =>
      conversations.list(includeTasks, includeSquads, includeDelegates, includeWaitingMembers).filter((chat) => readsAgent(connection, chat.agent)),
    'conversations.get': ({ id }) => conversations.get(id),
    'conversations.startReport': ({ id }) => conversations.startReport(id),
    'conversations.configuration': ({ id }) => conversations.configuration(id),
    'conversations.ownsProcess': async ({ id, pid }, connection) => {
      if (connection.channelTools && !ownsChannelTools(connection, id)) throw new Rejection('channel-tools-only', 'only a channel conversation\'s own tools may ask this')
      const stageId = conversations.stages(id).findLast((stage) => stage.endedAt === null)?.id
      return { owns: await conversationOwnsProcess((params) => sessions.request('processUnder', params), id, pid, stageId) }
    },
    'conversations.helper': ({ id }) => conversations.helper(id),
    'conversations.create': async ({ agent, projectPaths, worktree, branch, allowBypass, permissionMode, model, effort, serviceTier, deferStart, deferWorkspace, helperOf, helperContext, modelProvider, profileId, account, codingRulesDisabled, codingRuleIds }, connection) => {
      if (connection.mobile && (helperOf || profileId)) throw new Rejection('mobile-project-not-recent', 'pick a recent project')
      if (connection.mobile) {
        const recent = projects.recent()
        projectPaths = await Promise.all(projectPaths.map((folder) => phoneProject(folder, recent)))
      }
      const profile = profileId ? profileService().get(profileId) : undefined
      if (profile && (profile.agent !== agent || helperOf)) throw new Rejection('invalid-params', '智能体配置与会话不匹配')
      // A start that picks no mode takes the one the user holds the agent to; allowing everything
      // there is theirs, given on the agent, so the start need not say it may.
      const held = profile && permissionMode === undefined ? await profileService().heldMode(profile) : null
      // One that only reads is told so rather than fenced: the mode picked goes, by default its
      // agent's read-only one where it has one, as the composer offers first.
      const reading = profile?.capability === 'readOnly' && agentSupportsReadOnly(agent) ? agentDescriptor(agent).readOnlyMode : undefined
      return conversations.create(agent, projectPaths, held === 'bypass' || held === 'danger-full-access' ? true : allowBypass, { permissionMode: permissionMode ?? held ?? reading,
        model: model ?? profile?.model ?? undefined, effort: effort ?? (model && model !== profile?.model ? undefined : profile?.effort ?? undefined), worktree, branch, deferStart, deferWorkspace, helperOf, helperContext: helperOf ? helperContext : undefined,
        codingRulesDisabled: codingRulesDisabled ? true : undefined,
        codingRuleIds: codingRuleIds ?? undefined,
        modelProvider: profile?.modelProvider ?? modelProvider, profile, ...(account ? { account } : {}), ...(serviceTier ? { serviceTier } : {}) })
    },
    'conversations.chatCatalog': ({ agent, modelProvider, refresh, account }, connection) => conversations.chatCatalog(agent, modelProvider, !connection.mobile && refresh, account),
    'conversations.chatCatalogProblem': ({ agent }) => conversations.chatCatalogProblem(agent),
    'conversations.chatCommands': (params) => {
      if ('id' in params) {
        const conversation = conversations.get(params.id)
        if (conversation.taskId || conversation.discussionId || isLocked(conversation) || conversation.archivedAt != null) return null
        return conversations.chatCommands(conversation.agent, conversation.projectPaths, {
          cwd: conversation.workspacePath, profile: conversation.profile ?? undefined,
          account: conversation.chatOptions?.account ?? undefined, modelProvider: conversation.modelProvider ?? undefined
        })
      }
      const profile = params.profileId ? profileService().get(params.profileId) : undefined
      if (profile && profile.agent !== params.agent) throw new Rejection('invalid-params', '智能体配置与会话不匹配')
      return conversations.chatCommands(params.agent, params.projectPaths, { ...params, profile })
    },
    'conversations.translate': ({ id, text, to, model }) => translations.translate(conversations.get(id).agent, text, to, model, { kind: 'translation', conversationId: id, baseline: () => conversations.costBaseline(id) }, conversations.quickProvider(id)),
    'conversations.setAdditionalProjects': ({ id, projectPaths }) => conversations.setAdditionalProjects(id, projectPaths),
    'conversations.addProject': ({ id, projectPath }) => conversations.addProject(id, projectPath),
    'conversations.moveToProject': ({ id, projectPath }) => conversations.moveToProject(id, projectPath),
    'conversations.rename': ({ id, title }) => { notChannel(id); return conversations.rename(id, title) },
    'conversations.setPinned': ({ id, pinned }) => { notChannel(id); return conversations.setPinned(id, pinned) },
    'todos.list': ({ id }) => todosOf(id).list(id),
    'todos.open': () => {
      if (!todos) throw new Rejection('todos-unavailable')
      return todos.open()
    },
    'todos.routineOpen': ({ id }) => {
      const store = todosOf(id)
      const routineId = todoRoutine(id)
      return routineId ? store.openInRoutine(id, routineId) : []
    },
    'todos.add': ({ id, ...group }) => todosOf(id).add(id, group),
    'todos.agentAdd': ({ id, ...group }) => {
      const store = todosOf(id)
      const run = routines.todoRun(id)
      return run ? store.addInRun(id, group, run) : { groups: store.add(id, group), refused: [] }
    },
    'todos.agentCheck': ({ id, groupId, itemId, done }) => todosOf(id).checkByAgent(id, groupId, itemId, done, todoRoutine(id), routines.todoRun(id) !== null),
    'todos.handOver': ({ id, groupId, itemId }) => todosOf(id).handOver(id, groupId, itemId),
    'todos.check': ({ id, groupId, itemId, done }) => todosOf(id).check(id, groupId, itemId, done),
    'todos.checkMany': ({ items, done }) => {
      if (!todos) throw new Rejection('todos-unavailable')
      const valid: typeof items = []
      const failed: Array<{ conversationId: string; groupId: string; itemId: string; reason: string }> = []
      const known = new Map<string, boolean>()
      for (const item of items) {
        let exists = known.get(item.conversationId)
        if (exists === undefined) {
          try {
            conversations.get(item.conversationId)
            exists = true
          } catch {
            exists = false
          }
          known.set(item.conversationId, exists)
        }
        if (exists) valid.push(item)
        else failed.push({ ...item, reason: 'conversation-not-found' })
      }
      return { failed: [...failed, ...(valid.length > 0 ? todos.checkMany(valid, done) : [])] }
    },
    'todos.edit': ({ id, groupId, itemId, text }) => todosOf(id).edit(id, groupId, itemId, text),
    'todos.remove': ({ id, groupId, itemId }) => todosOf(id).remove(id, groupId, itemId),
    'conversations.setArchived': ({ id, archived }) => { notChannel(id); return conversations.setArchived(id, archived) },
    'conversations.continue': ({ id, allowBypass, skipProjectSetup }) => continueAsUser(id, allowBypass, skipProjectSetup),
    'conversations.handoff': async ({ id, agent, note, stopRunning, allowBypass, permissionMode, model, effort, references, images, modelProvider, serviceTier, account }) => {
      sources.automatic?.takeover(id)
      const said = await withAsked(additions.remembered(id, note, undefined, references), note, references)
      return conversations.handoff(id, agent, said.text, stopRunning, allowBypass, { permissionMode, model, effort, references: said.references, images, modelProvider, serviceTier, account })
    },
    'conversations.fork': ({ id, stageId, itemId }) => conversations.fork(id, stageId, itemId),
    'conversations.rewindCheck': ({ id, stageId, itemId }) => conversations.rewindCheck(id, stageId, itemId),
    'conversations.rewind': ({ id, stageId, itemId, text, images, references, restoreFiles }) => {
      notChannel(id)
      const at = Date.now()
      return userSent(id, async () => {
        profiles?.guardUser(id, true)
        squads?.guardUser(id, true)
        // Sent again in its place, the edited message gets fresh context as a new one does.
        const adding = additions.prepare(id, text, undefined, references)
        const addition = adding ? await adding : null
        const sent = addition ? withPromptAddition(text, references, addition) : { text, references }
        const result = await conversations.rewind(id, stageId, itemId, sent.text, images, sent.references, restoreFiles)
        reviews?.userSaid(id, text)
        memory?.said(id, text, undefined, references, 'own', at)
        return result
      })
    },
    // A mode the user picks is theirs to answer for: a run nobody watched stops answering for them.
    'conversations.setModelProvider': ({ id, modelProvider }) => { notChannel(id); profiles?.guardUser(id, true); squads?.guardUser(id, true); return conversations.setModelProvider(id, modelProvider) },
    'conversations.setAccount': ({ id, account }) => { notChannel(id); profiles?.guardUser(id, true); squads?.guardUser(id, true); return conversations.setAccount(id, account) },
    'conversations.setOption': async ({ id, option, value }) => {
      notChannel(id); profiles?.guardUser(id, true)
      // A team member's mode is the user's to adjust for the rest of its run; the rest stays the team's.
      const member = option === 'permissionMode' && squads && conversations.get(id).squadRunId
      if (!member) squads?.guardUser(id, true)
      if (option === 'permissionMode') conversations.attend(id)
      if (member) await squads.setMemberMode(id, value)
      else await conversations.setOption(id, option, value)
      return OK
    },
    'conversations.remoteWork': ({ id }) => Boolean(remoteExecutor?.workIdForConversation(id)),
    // Local to the executor's owner: a provider outage can stall a dispatched work mid-turn, where
    // changing a model is normally refused as chat-busy. Interrupt the stuck turn, suspend settlement
    // so the interrupt does not close the work, switch the model in the same session and resume it —
    // the ref→workId binding stays intact and the result still rides back to the initiator.
    'remoteWorks.switchModel': async ({ conversationId, model, effort }) => {
      const workId = remoteExecutor?.workIdForConversation(conversationId)
      if (!remoteExecutor || !workId) throw new Rejection('session-gone', '这条会话不是本机执行的跨机工作')
      // Only a work still running may switch in place: a settled one stays settled, so switching
      // cannot revive it and its result cannot ride back a second time (FR-05).
      const work = remoteWorkService().find(workId)
      if (!work || work.state !== 'running') throw new Rejection('work-settled', '这项工作已结束，不能再切换模型续跑')
      const conversation = conversations.get(conversationId)
      remoteExecutor.beginModelSwitch(conversationId)
      let switched = false
      try {
        if (conversation.sessionId !== null) {
          try { await conversations.interrupt(conversationId) } catch (error) {
            if (!(error instanceof Rejection && (error.reason === 'chat-idle' || error.reason === 'chat-not-running'))) throw error
          }
        }
        await conversations.setOption(conversationId, 'model', model)
        if (effort !== undefined) await conversations.setOption(conversationId, 'effort', effort)
        switched = true
        await remoteExecutor.resume(conversationId, '已切换模型以恢复供应商故障，请从中断处继续完成队长分配的工作，按原工作分支要求提交并报告结果。')
        return OK
      } catch (error) {
        if (!switched) {
          // A recovery that fails too leaves the work stalled with no turn running: never pass
          // silently — the node-activity page must carry why (FR-10).
          await remoteExecutor.resume(conversationId, '模型切换未成功，请继续完成队长分配的工作，按原工作分支要求提交并报告结果。').catch((recoveryError) => {
            console.error('[antumi-core] resuming a remote work after a failed model switch did not take', recoveryError)
            remoteWorkService().recordSwitchRecovery(workId, recoveryError instanceof Error ? recoveryError.message : String(recoveryError))
          })
        }
        throw error
      } finally {
        remoteExecutor.endModelSwitch(conversationId)
      }
    },
    'conversations.send': (params, connection) => {
      const check = () => {
        const { taskId } = conversations.get(params.id)
        if (taskId && service.isLaunching(taskId) && service.get(taskId).sourceInvestigationConversationId === params.id) {
          throw new Rejection('run-in-progress')
        }
        if (connection.mobile) taskChatReadyForPhone(params.id)
      }
      check()
      // Where a person's message from a client enters (and conversations.rewind, an edited one sent
      // again): plugins may add context to it here, and the memory store what it remembers, and
      // nowhere a plugin, routine, channel, delegation or queue sends from.
      const at = Date.now()
      const adding = additions.prepare(params.id, params.text, params.ref, params.references)
      if (!adding) return sendUserMessage(params, check)
      return additions.sending(params.id, adding, (addition) => sendUserMessage(params, check, addition ?? undefined, at))
    },
    'conversations.moveQueued': ({ id, ref, direction }) => { notChannel(id); conversations.moveQueued(id, ref, direction); return OK },
    'conversations.cancelQueued': ({ id, ref, requireQueued }) => { notChannel(id); conversations.cancelQueued(id, ref, requireQueued); return OK },
    'conversations.sendQueued': ({ id, ref, now }, connection) => {
      notChannel(id)
      if (connection.mobile) {
        taskChatReadyForPhone(id)
        profiles?.guardUser(id, true)
        squads?.guardUser(id, true)
      }
      return userSent(id, async () => { await conversations.sendQueued(id, ref, now); return OK })
    },
    'conversations.setUsageLimitAutoContinue': ({ id, stageId, itemId, autoContinue }) => { notChannel(id);
      if (autoContinue) sources.automatic?.takeover(id)
      limits.setAutoContinue(id, stageId, itemId, autoContinue)
      return OK
    },
    'conversations.retryUsageLimit': async ({ id, stageId, itemId }) => { notChannel(id); await limits.retry(id, stageId, itemId); sources.automatic?.answered(id); return OK },
    'conversations.retryTurn': async ({ id, stageId, itemId, syncOnly }) => {
      guardChatChanges(id)
      const { taskId } = conversations.get(id)
      if (syncOnly) {
        await conversations.retryTurn(id, stageId, itemId, undefined, true)
        return OK
      }
      if (taskId) service.checkResumeChat(taskId, id)
      await userActed(id, () => conversations.retryTurn(id, stageId, itemId, taskId ? {
        resume: () => {
          service.checkResumeChat(taskId, id)
          return service.resumeChat(taskId, undefined, true)
        },
        checkSend: () => service.checkChatSend(taskId, conversations.get(id))
      } : undefined))
      sources.automatic?.answered(id)
      return OK
    },
    'conversations.resolveDelegationDelivery': async ({ id, batchId, action }) => { notChannel(id); await conversations.resolveDelegationDelivery(id, batchId, action); return OK },
    'conversations.interrupt': ({ id, settle, sessionId, interruptTurnKey }) => interruptUserTurn(id, undefined, settle, sessionId && interruptTurnKey ? { sessionId, interruptTurnKey } : undefined),
    'conversations.stopInterruptedTurn': async ({ id, sessionId, interruptTurnKey }) => {
      const current = () => conversations.matchesInterruptTurn(id, sessionId, interruptTurnKey)
      if (!current()) return conversations.get(id)
      // A call the turn handed out after the interrupt would come back and wake the stopped agent.
      await profiles?.cancelForParent(id, current)
      if (!current()) return conversations.get(id)
      // No await between matching the turn and stop() reserving its owned session.
      const stopped = await userActed(id, () => conversations.stop(id))
      sources.automatic?.takeover(id, 'user-stopped')
      return stopped
    },
    'conversations.stopBackground': async ({ id, itemId }) => { notChannel(id); await conversations.stopBackground(id, itemId); return OK },
    'conversations.respond': ({ id, requestId, ...answer }) => respondAsUser(id, requestId, answer),
    // Read after subscribing, so an item that changes in between reaches the client either way.
    'conversations.watchChat': ({ id, limit, delivery }, connection) => {
      connection.watching.add(id)
      const result = page(id, undefined, limit, connection)
      return delivery ? { ...result, deliveryStatus: conversations.sendDeliveryStatus(id, delivery.ref, delivery.attempt) } : result
    },
    'conversations.unwatchChat': ({ id }, connection) => { connection.watching.delete(id); return OK },
    'conversations.chatItems': ({ id, before, beforeItem, limit }, connection) => page(id, before, limit, connection, beforeItem),
    // Any idle time will do: Infinity is past every agent's last activity.
    'conversations.releaseIdle': async () => ({ released: await conversations.releaseIdle(Infinity) }),
    'conversations.stop': async ({ id }) => {
      const stopped = await userActed(id, async () => {
        const child = conversations.get(id)
        if (child.agentCallId && child.parentConversationId) { await profiles?.cancel(child.parentConversationId, child.agentCallId); return conversations.get(id) }
        await profiles?.cancelForParent(id)
        const run = squads?.roster(id)
        if (run?.leaderConversationId === id && run.state === 'running') await squads?.control(run.id, 'stop')
        return conversations.stop(id)
      })
      sources.automatic?.takeover(id, 'user-stopped')
      return stopped
    },
    'conversations.delete': async ({ id }) => {
      const task = service.taskForInvestigation(id)
      if (task && !task.sourceInvestigationOnly) throw new Rejection('task-conversation', '请从关联任务管理这条会话')
      profiles?.guardUser(id, true)
      await profiles?.cancelForParent(id)
      squads?.guardUser(id, true)
      await conversations.delete(id)
      // A task that only stands for this investigation on the board has nothing left to show.
      if (task) await service.delete(task.id)
      return OK
    },
    'conversations.retireImpact': ({ ids }) => {
      const delegates = conversations.delegatesOf(ids)
      const callers = [...ids, ...delegates]
      const owners = new Set(callers)
      const sum = (count: (id: string) => number) => callers.reduce((total, id) => total + count(id), 0)
      return {
        delegates,
        runningDelegates: sum((id) => profiles?.summary(id)?.open ?? 0),
        dispatched: sum((id) => (taskCalls?.summary(id).open ?? 0) + (squadCalls?.summary(id).open ?? 0)),
        terminals: terminals.list().filter((terminal) => terminal.conversationId != null && owners.has(terminal.conversationId) && !terminal.exited).length
      }
    },
    'conversations.messages': ({ id }) => conversations.messages(id),
    'conversations.stages': ({ id }) => conversations.stages(id),
    'conversations.branches': ({ id }) => conversations.branches(id),
    'conversations.branchOptions': ({ id }) => conversations.branchOptions(id),
    'projects.branches': async ({ path }, connection) => {
      return conversations.projectBranchOptions(connection.mobile ? await phoneProject(path, projects.recent()) : path)
    },
    'conversations.switchBranch': async ({ id, project, ref }) => { await git.execute({ kind: 'conversation', id, project }, { kind: 'switch', ref }); return conversations.get(id) },
    'conversations.createBranch': async ({ id, project, name }) => { await git.execute({ kind: 'conversation', id, project }, { kind: 'create', name, ref: 'HEAD', checkout: true }); return conversations.get(id) },
    'conversations.commitPush': async ({ id, project, message }) => { const result = await git.execute({ kind: 'conversation', id, project }, { kind: 'commit', message, push: true }); return { commit: result.commit ?? '', branch: result.branch ?? '', upstream: result.upstream ?? '' } },
    'conversations.commit': async ({ id, project, message }) => { const result = await git.execute({ kind: 'conversation', id, project }, { kind: 'commit', message, push: false }); return { commit: result.commit ?? '', branch: result.branch ?? '' } },
    'conversations.push': async ({ id, project }) => { const result = await git.execute({ kind: 'conversation', id, project }, { kind: 'push' }); return { branch: result.branch ?? '', upstream: result.upstream ?? '' } },
    'conversations.search': ({ query, includeTasks, includeDelegates }) => conversations.search(query, includeTasks, includeDelegates),
    'conversations.changes': ({ id }) => conversations.changes(id),
    'conversations.diff': ({ id, project, file }) => conversations.diff(id, project, file),
    // The agent's side: its MCP server is launched for one conversation and names it here. The
    // token in core.json already grants everything, so this scopes correctness, not trust.
    'browser.tabs': ({ conversationId }) => browser.agentTabs(conversationId),
    'browser.open': ({ conversationId, url, viewport }) => browser.open(conversationId, url, viewport),
    'browser.navigate': ({ conversationId, tabId, to, viewport }) => browser.navigate(conversationId, tabId, to, viewport),
    'browser.setViewport': ({ conversationId, tabId, viewport }) => browser.setViewport(conversationId, tabId, viewport),
    'browser.snapshot': ({ conversationId, tabId }) => browser.snapshot(conversationId, tabId),
    'browser.screenshot': ({ conversationId, tabId, ...options }) => browser.screenshot(conversationId, tabId, options),
    'browser.click': ({ conversationId, tabId, ...params }) => browser.click(conversationId, tabId, params),
    'browser.type': ({ conversationId, tabId, ...params }) => browser.type(conversationId, tabId, params),
    'browser.press': ({ conversationId, tabId, ...params }) => browser.press(conversationId, tabId, params),
    'browser.hover': ({ conversationId, tabId, ...params }) => browser.hover(conversationId, tabId, params),
    'browser.scroll': ({ conversationId, tabId, ...params }) => browser.scroll(conversationId, tabId, params),
    'browser.select': ({ conversationId, tabId, ...params }) => browser.select(conversationId, tabId, params),
    'browser.wait': ({ conversationId, tabId, ...params }) => browser.wait(conversationId, tabId, params),
    'browser.console': ({ conversationId, tabId, sinceNavigation, requestId }) => browser.console(conversationId, tabId, sinceNavigation ?? false, requestId),
    'browser.upload': ({ conversationId, tabId, ref, files }) => browser.upload(conversationId, tabId, ref, files),
    'browser.downloads': ({ conversationId, tabId }, connection) => browser.downloads(connection, conversationId, tabId),
    'browser.downloadAction': async ({ id, action }, connection) => { await browser.downloadAction(connection, id, action); return OK },
    'browser.close': async ({ conversationId, tabId }) => {
      await browser.close(conversationId, tabId)
      return OK
    },
    // The user's side.
    'browser.status': () => browser.status(),
    'browser.watch': ({ conversationId }, connection) => browser.watch(connection, conversationId),
    'browser.unwatch': ({ conversationId }, connection) => {
      browser.unwatch(connection, conversationId)
      return OK
    },
    'browser.watchAll': (_params, connection) => browser.watchAll(connection),
    'browser.unwatchAll': (_params, connection) => {
      browser.unwatchAll(connection)
      return OK
    },
    'browser.userNavigate': ({ tabId, to }, connection) => browser.userNavigate(connection, tabId, to),
    'browser.userViewport': ({ tabId, viewport }, connection) => browser.userViewport(connection, tabId, viewport),
    'browser.newTab': ({ conversationId, url }, connection) => browser.newTab(connection, conversationId ?? null, url),
    'browser.closeTab': async ({ tabId }, connection) => {
      await browser.closeTab(connection, tabId)
      return OK
    },
    'browser.handBack': ({ tabId }, connection) => {
      browser.handBack(connection, tabId)
      return OK
    },
    'browser.userScreenshot': ({ tabId }, connection) => browser.userScreenshot(connection, tabId),
    'browser.shareTab': ({ tabId, conversationId }, connection) => {
      if (conversationId) {
        const target = conversations.get(conversationId)
        if (target.archivedAt != null) throw new Rejection('conversation-archived', '请先恢复会话再共享标签页')
      }
      return browser.shareTab(connection, tabId, conversationId)
    },
    'browser.capture': ({ tabId, mode, accent }, connection) => browser.capture(connection, tabId, mode, accent),
    'browser.cancelCapture': async ({ tabId }, connection) => { await browser.cancelCapture(connection, tabId); return OK },
    'browser.devtools': async ({ tabId }, connection) => { await browser.devtools(connection, tabId); return OK },
    'browser.userConsole': ({ tabId, requestId }, connection) => browser.userConsole(connection, tabId, requestId),
    'attachments.begin': ({ size }, connection) => ({ uploadId: attachments.uploads.begin(connection, size) }),
    'attachments.append': ({ uploadId, offset, data }, connection) => {
      attachments.uploads.append(connection, uploadId, offset, data)
      return OK
    },
    'attachments.commit': ({ uploadId }, connection) => attachments.uploads.commit(connection, uploadId),
    'attachments.commitFile': async ({ uploadId, conversationId, name }, connection) => {
      conversations.get(conversationId)
      return attachments.uploads.commitFile(connection, uploadId, conversationId, name)
    },
    'attachments.commitText': async ({ uploadId, conversationId }, connection) => {
      conversations.get(conversationId)
      return { path: await attachments.uploads.commitText(connection, uploadId, conversationId) }
    },
    'attachments.commitDiscussionText': ({ uploadId, name }, connection) => attachments.uploads.commitDiscussionText(connection, uploadId, name),
    'attachments.stat': async ({ id }) => {
      const info = await attachments.store.info(id)
      if (!info) {
        throw new Rejection('attachment-not-found', `no image ${id}`)
      }
      return info
    },
    'attachments.read': async ({ id, offset, length }) => ({
      data: Buffer.from(await attachments.store.read(id, offset, length)).toString('base64')
    }),
    'attachments.usage': () => {
      if (!attachments.sweeper) throw new Rejection('unsupported', 'this core does not sweep attachments')
      return attachments.sweeper.usage(SWEEP_GRACE_MS)
    },
    'attachments.sweep': () => {
      if (!attachments.sweeper) throw new Rejection('unsupported', 'this core does not sweep attachments')
      return attachments.sweeper.sweep(SWEEP_GRACE_MS)
    },
    'ports.list': () => ports.list(),
    'ports.stop': async (ref) => { await ports.stop(ref); return OK },
    'terminals.list': () => terminals.list(),
    'terminals.open': ({ cwd, colorPrompt }) => terminals.open(cwd, colorPrompt),
    'terminals.run': ({ conversationId, command, cwd }) => {
      if (workspaceReadOnlyFor(conversations.get(conversationId))) throw new Rejection('read-only-workspace')
      return agentTerminals.run(conversationId, command, cwd)
    },
    'terminals.read': ({ conversationId, id, tail }) => terminals.read(conversationId, id, tail),
    'terminals.stop': async ({ conversationId, id, close }) => {
      await terminals.stop(conversationId, id, close)
      return { ...OK, closed: close ?? false }
    },
    'terminals.close': async ({ id }) => {
      await terminals.kill(id)
      return OK
    },
    'terminalCommands.list': () => terminalCommands.list(),
    'terminalCommands.save': (params) => terminalCommands.save(params),
    'terminalCommands.delete': ({ id }) => {
      terminalCommands.delete(id)
      return OK
    },
    'bookmarks.list': () => bookmarkStore().list(),
    'bookmarks.add': (params) => bookmarkStore().add(params),
    'bookmarks.delete': ({ id }) => {
      bookmarkStore().delete(id)
      return OK
    },
    'bookmarks.import': ({ bookmarks: imported }) => bookmarkStore().import(imported),
    'browser.sites': () => siteStore().list(),
    'browser.allowSite': ({ host }) => {
      const named = browserHostOf(host)
      if (!named) throw new Rejection('browser-site-invalid')
      siteStore().allow(named)
      return siteStore().list()
    },
    'browser.forgetSite': ({ host }) => {
      siteStore().forget(host)
      return OK
    },
    'browserHistory.search': ({ query, agents, limit, order }) => historyStore().search(query, agents, limit, order),
    'browserHistory.delete': ({ url, conversationId }) => {
      historyStore().delete(url, conversationId)
      return OK
    },
    'browserHistory.clear': () => {
      historyStore().clear()
      return OK
    },
    'chatCommands.list': () => chatCommands.list(),
    'chatCommands.save': (params) => chatCommands.save(params),
    'chatCommands.delete': ({ id }) => {
      chatCommands.delete(id)
      return OK
    },
    'chatCommands.pin': ({ id, pinned }) => chatCommands.pin(id, pinned),
    'codingRules.list': () => codingRuleService().list(),
    'codingRules.save': (params) => codingRuleService().save(params),
    'codingRules.delete': ({ id }) => {
      codingRuleService().delete(id)
      return OK
    },
    'codingRules.reorder': ({ ids }) => codingRuleService().reorder(ids),
    'codingRules.preview': (params) => codingRuleService().preview(params),
    'codingRules.readNativeFile': ({ path, projectPaths }) => codingRuleService().readNativeFile(path, projectPaths),
    'codingRules.conversationSnapshots': ({ id }) => codingRuleService().conversationSnapshots(conversations.get(id)),
    'sessions.attach': async ({ sessionId, fromOffset, maxChars }, connection) => {
      // A panel-owned pipe prints a login helper's messages; an agent pipe carries private protocol
      // frames. Check before subscribing, while preserving older clients' direct PTY attachments.
      if (!terminals.owns(sessionId) && (await sessions.request('attach', { sessionId, maxChars: 0 })).io === 'pipe') {
        throw new Rejection('chat-session', 'this session runs in chat mode')
      }
      connection.attached.add(sessionId)
      try {
        const { buffer, bufferStart, endOffset, exited } = await sessions.request('attach', {
          sessionId,
          ...(fromOffset !== undefined ? { fromOffset } : {}),
          ...(maxChars !== undefined ? { maxChars } : {})
        })
        let start = Math.max(bufferStart, Math.min(fromOffset ?? bufferStart, endOffset))
        if (maxChars !== undefined) start = Math.max(start, endOffset - maxChars)
        return { buffer: buffer.slice(start - bufferStart), bufferStart: start, endOffset, exited }
      } catch (error) {
        connection.attached.delete(sessionId)
        throw error
      }
    },
    'sessions.detach': ({ sessionId }, connection) => {
      connection.attached.delete(sessionId)
      return OK
    },
    // Keystrokes go to the terminal panel's shells only: anything else the daemon runs is an agent
    // or the browser, reading JSON on its stdin.
    'sessions.write': async ({ sessionId, data }) => {
      if (!terminals.owns(sessionId)) throw new Rejection('chat-session', 'this session runs in chat mode')
      await sessions.request('write', { sessionId, data })
      return OK
    },
    'sessions.resize': async ({ sessionId, cols, rows }) => {
      if (!terminals.owns(sessionId)) return OK
      await sessions.request('resize', { sessionId, cols, rows })
      return OK
    },
    'projects.recent': () => projects.recent(),
    'projects.list': async (_, connection) => { guardPeerCall(connection, 'projects.list'); return declaredProjects() },
    'projects.suggestions': () => {
      void projects.refreshKeys().catch((error: unknown) => console.error('[antumi-core] reading project remotes failed:', error))
      return projects.suggestions()
    },
    'projects.describe': ({ paths }) => projects.describe(paths),
    'worktrees.list': ({ conversationIds, external }) => worktrees.list(conversationIds, external),
    'worktrees.clean': ({ paths, deleteBranch }) => worktrees.clean(paths, deleteBranch),
    'projects.findFile': ({ roots, path }) => findFiles(roots, path),
    'projects.searchFiles': ({ roots, query }) => searchFiles(roots, query),
    'projects.icon': ({ path }) => projectIcon(path),
    'mobile.draftCompletions': async ({ agent, projectPaths, modelProvider, permissionMode, kind, query }) => {
      const recent = projects.recent()
      const roots = await Promise.all(projectPaths.map((folder) => phoneProject(folder, recent)))
      if (kind === 'command') return { commands: await conversations.chatCommands(agent, roots, { modelProvider }) ?? [] }
      const files = await searchFiles(roots, query)
      if (agentDescriptor(agent).capabilities.antumiMcp === false) return { files, agents: [], squads: [] }
      return {
        files, agents: profiles?.draftTargets() ?? [],
        squads: squadCalls?.draftTargets({ permissionMode, allowBypass: true }).filter((target) => target.reason === null) ?? []
      }
    },
    'conversations.searchFiles': ({ id, query }) => {
      const conversation = conversations.get(id)
      return searchFiles(conversation.projectPaths.length ? conversation.projectPaths : [conversation.workspacePath], query)
    },
    'projects.forget': ({ path }) => {
      projects.forget(path)
      return OK
    },
    'projects.config': ({ path }) => requireProjectConfigs().info(path),
    'projects.writeConfig': ({ path, config }) => requireProjectConfigs().write(path, config),
    'projects.suggestConfig': ({ path }) => suggestForProject(path),
    'projects.trustConfig': async ({ path, hash }) => {
      await requireProjectConfigs().trust(path, hash)
      return OK
    },
    'repos.recent': () => projects.recent(),
    'repos.forget': ({ path }) => {
      projects.forget(path)
      return OK
    },
    'usage.list': ({ windowKinds }, connection) => readableUsage(connection.usageKinds, windowKinds, usage.list()),
    'usage.refresh': async ({ windowKinds }, connection) => readableUsage(connection.usageKinds, windowKinds, await usage.requestRefresh()),
    'usage.history': (filter) => { if (!analytics) throw new Rejection('usage-unavailable'); return analytics.history(filter) },
    'usage.scan': async () => { if (!analytics) throw new Rejection('usage-unavailable'); await analytics.scan(); return analytics.status() },
    'usage.forecasts': () => analytics?.forecasts(usage.list()) ?? [],
    'usage.automation': () => automation?.state() ?? { policies: [], recent: [] },
    'usage.configureAutomation': (policy) => { if (!automation) throw new Rejection('usage-unavailable'); return automation.configure(policy) },
    'usage.retryReset': async ({ id }) => { if (!automation) throw new Rejection('usage-unavailable'); return automation.retry(id) },
    'usage.useResetCredit': async ({ agent, account, requestId, creditId }) => ({ outcome: automation
      ? await automation.manual(agent, account ?? 'default', requestId, creditId) : await usage.useResetCredit(agent, requestId, creditId, account) }),
    'agents.stats': () => runs.stats(),
    'agents.conversationStats': () => turns.stats(),
    'dashboard.stats': ({ includeSmallModels, ...params }) => {
      const options = { ...params, now: Date.now() }
      const since = dashboardSince(options)
      return summarizeDashboard(runs.endedSince(since), turns.endedSince(since), options, includeSmallModels ? smallModels?.statsSince(since) : undefined)
    },
    'milestones.get': () => { if (!milestones) throw new Rejection('milestones-unavailable'); return milestones.read() },
    'schedules.list': () => schedules.list(),
    'schedules.create': ({ target, notBefore }) => schedules.create(target, notBefore),
    'schedules.update': ({ id, notBefore, text }) => schedules.update(id, { notBefore, text }),
    'schedules.reorder': ({ ids }) => { schedules.reorder(ids); return OK },
    'schedules.cancel': ({ id }) => schedules.cancel(id),
    'schedules.runNow': ({ id }) => schedules.runNow(id),
    'schedules.clear': () => { schedules.clear(); return OK },
    'mobile.routines': () => routines.list().map(routineSummary),
    'routines.list': () => routines.list(),
    'routines.previewCron': ({ expression }) => routines.previewCron(expression),
    'routines.create': (fields) => routines.create(fields),
    'routines.update': ({ id, ...patch }) => routines.update(id, patch),
    'routines.delete': ({ id }) => { routines.delete(id); return OK },
    'routines.runNow': ({ id }) => routines.runNow(id),
    'routines.runs': ({ routineId, before, limit }) => routines.runs(routineId, before ?? null, limit),
    'routines.markSeen': ({ runId }) => { routines.markSeen(runId); return OK },
    'routines.markConversationSeen': ({ id }) => { routines.markConversationSeen(id); return OK },
    'routines.markAllSeen': ({ routineId }) => { routines.markAllSeen(routineId); return OK },
    'discussions.list': () => discussions.list(),
    'discussions.get': ({ id }) => discussions.get(id),
    'discussions.create': (fields) => discussions.create(fields),
    'discussions.suggestFormat': (ask) => formatSuggestions.suggest(ask),
    'discussions.posts': ({ id }) => discussions.posts(id),
    'discussions.post': ({ id, text, mentions, images, files, ref }) => discussions.post(id, text, mentions, { images, files }, ref),
    'discussions.newTopic': ({ id, text, images, files }) => discussions.newTopic(id, text, { images, files }),
    'discussions.readText': async ({ id, postId, fileId, offset, length }) => ({
      data: Buffer.from(await discussions.readText(id, postId, fileId, offset, length)).toString('base64')
    }),
    'discussions.control': ({ id, action }) => discussions.control(id, action),
    'discussions.rename': ({ id, title }) => discussions.rename(id, title),
    'discussions.addMember': ({ id, member }) => discussions.addMember(id, member),
    'discussions.removeMember': ({ id, memberId }) => discussions.removeMember(id, memberId),
    'discussions.setProjects': ({ id, projectPaths }) => discussions.setProjects(id, projectPaths),
    'discussions.setPinned': ({ id, pinned }) => discussions.setPinned(id, pinned),
    'discussions.setArchived': ({ id, archived }) => discussions.setArchived(id, archived),
    'discussions.delete': async ({ id }) => { await discussions.delete(id); return OK },
    'discussionPresets.list': () => presetService().list(),
    'discussionPresets.save': ({ id, ...fields }) => presetService().save(fields, id),
    'discussionPresets.saveFromDiscussion': ({ discussionId, name, description }) => presetService().saveFromDiscussion(discussionId, name, description),
    'discussionPresets.delete': ({ id }) => { presetService().delete(id); return OK },
    'sources.list': () => sources.list(),
    'sources.saveAutoInvestigation': ({ provider, instance, config }) => sources.saveAutoInvestigation(provider, instance, config),
    'sources.fix': ({ id }) => sources.automatic?.pending(id)?.fix ?? null,
    'sources.autoInvestigations': ({ provider, instance, cursor, limit }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.list(provider, instance, cursor, limit)
    },
    'sources.retryAutoInvestigation': ({ id }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.retry(id)
    },
    'sources.cancelAutoInvestigation': ({ id }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.cancel(id)
    },
    'sources.autoInvestigation': ({ id }) => sources.automatic?.run(id) ?? null,
    // Core's own go-ahead, not the user's message: the run stays automatic.
    'sources.continueAutoInvestigation': ({ id }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.proceed(id)
    },
    'sources.saveSettings': (params) => sources.saveSettings(params),
    'sources.login': ({ provider, instance, flowId }, connection) => ({
      flowId: sources.login(connection, provider, instance, flowId)
    }),
    'sources.answer': ({ flowId, promptId, value }, connection) => {
      sources.answer(connection, flowId, promptId, value)
      return OK
    },
    'sources.cancelLogin': ({ flowId }, connection) => {
      sources.cancelLogin(connection, flowId)
      return OK
    },
    'sources.disconnect': async ({ provider, instance }) => {
      await sources.disconnect(provider, instance)
      return OK
    },
    'sources.updateSummaries': () => sourceUpdates?.summaries() ?? [],
    'sources.updates': ({ target, before }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.page(target, before) },
    'sources.refreshUpdates': ({ target }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.refresh(target) },
    'sources.setWatching': ({ target, watching }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.watching(target, watching) },
    'sources.markUpdatesSeen': ({ target, through }) => { if (!sourceUpdates) throw new Rejection('source-comments-unavailable'); return sourceUpdates.seen(target, through) },
    'sources.sendUpdates': ({ target, requestId, through }) => {
      if (!sourceUpdates) throw new Rejection('source-comments-unavailable')
      const id = target.kind === 'task' ? service.get(target.id).conversationId : target.id
      if (!id) throw new Rejection('no-chat')
      return userSent(id, () => { profiles?.guardUser(id, true); squads?.guardUser(id, true); return sourceUpdates.send(target, requestId, through).then((delivery) => SourceDeliveryInfo.parse(delivery)) })
    },
    'sources.inbox': () => sources.inboxes(),
    'sources.refresh': ({ provider, instance }) => sources.refresh(provider, instance),
    'sources.issue': ({ provider, instance, key, images }) => sources.issue(provider, instance, key, images),
    'sources.issueComments': ({ provider, instance, key, options }) => sources.issueComments(provider, instance, key, options),
    'sources.import': ({ provider, instance, key, agent }) => sources.import(provider, instance, key, agent ?? null),
    'sources.investigate': ({ provider, instance, key, ...options }) => sources.investigate(provider, instance, key, options),
    'sources.retryInvestigation': ({ id }) => sources.retryInvestigation(id),
    'sources.dismiss': ({ provider, instance, key }) => sources.dismiss(provider, instance, key),
    'sources.restore': ({ provider, instance, key }) => sources.restore(provider, instance, key),
    'sources.resync': ({ taskId }) => sources.resync(taskId),
    'sources.writeback': ({ target }) => writer().view(target),
    'sources.writebackTransitions': ({ target }) => writer().transitions(target),
    'sources.writebackTransition': ({ target, id }) => writer().transition(target, id),
    'sources.writebackComment': ({ target, markdown }) => writer().comment(target, markdown),
    'sources.writebackRetry': ({ id }) => writer().retry(id),
    'sources.saveWriteback': ({ provider, instance, config, lanes, options }) => sources.saveWriteback(provider, instance, config, lanes, options),
    'sources.allowReplies': ({ provider, instance, person }) => sources.allowReplies(provider, instance, person),
    'sources.writebackPlan': ({ target, trigger }) => writer().plan(target, trigger),
    // A task's chat writes for the task, an investigation for itself.
    'sources.saveReport': ({ conversationId, text, ...result }) => {
      const conversation = conversations.get(conversationId)
      return writer().saveReport(conversation.taskId ? { kind: 'task', id: conversation.taskId } : { kind: 'conversation', id: conversation.id }, text, result)
    },
    'sources.createTask': ({ id, task }) => {
      if (!sources.automatic) throw new Rejection('invalid-configuration', '事项自动化尚未就绪')
      return sources.automatic.createTask(id, task)
    },
    'sources.proposeTask': ({ id, task }) => {
      if (!sources.automatic) throw new Rejection('source-investigate-unavailable')
      return sources.automatic.proposeTask(id, task)
    },
    'sources.taskDraft': ({ id }) => sources.automatic?.taskDraft(id) ?? null,
    'sources.createTaskFromDraft': ({ id, draftId, task }) => createFromSourceDraft(id, draftId, task),
    'sources.startRepair': ({ id, draftId, permissionMode }) => startRepair(id, draftId, permissionMode),
    'danmaku.generate': (params) => danmakuService().generate(params),
    'danmaku.status': (params) => danmakuService().status(params),
    'danmaku.corpus': (params) => danmakuService().corpus(params),
    'danmaku.clearCorpus': ({ tone }) => danmakuService().clearCorpus(tone)
  }
}