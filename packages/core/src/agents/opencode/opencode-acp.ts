import { z } from 'zod'
import type { ChatReference, ChatTurnState } from '@antumi/protocol'
import { Rejection } from '../../rejection'
import type { ChatImageFile, ChatOutgoing, ChatRecord, ChatStageOptions } from '../../chat-driver'
import { ACP_LITERAL_PROMPT } from '../acp/acp-dialect'
import { AcpConfigs, valuesOf } from '../acp/acp-schema'
import { AcpDriver } from '../acp/acp-driver'
import { OPENCODE_GOAL_REVIEW_AGENT } from './opencode-config'
import { opencodeDialect } from './opencode-dialect'
import {
  GOAL_RESUME_FEEDBACK,
  GOAL_USAGE,
  MAX_GOAL_OBJECTIVE,
  MAX_GOAL_ROUNDS,
  MAX_GOAL_STALLS,
  OpenCodeGoalStateSchema,
  boundEvidenceEntries,
  buildGoalContinuationPrompt,
  buildGoalJudgePrompt,
  buildGoalKickoffPrompt,
  buildGoalResumePrompt,
  clipMiddle,
  describeGoalState,
  formatGoalConversationEvidence,
  parseGoalVerdict,
  parseOpenCodeGoalCommand,
  sameGoalReason,
  snapshotPriorGoalEvidence,
  type OpenCodeGoalState,
  type ToolSupplementalEvidence
} from './opencode-goal'

export const OPENCODE_MODES = opencodeDialect.modes
export const OPENCODE_GOAL_META = 'antumi/opencodeGoal'
export const OPENCODE_REPLAY_EVIDENCE_META = 'antumi/opencodeReplayEvidence'
export const OPENCODE_REPLAY_CHUNK_META = 'antumi/opencodeReplayChunk'

const INTERNAL_PREFIX = 'opencode-goal-'
const GOAL_CHECKING = '正在检查目标完成情况'
const MAX_PENDING_CLEANUPS = 32
const MAX_REPLAY_EVIDENCE_ITEMS = 128
const MAX_LIVE_TOOL_SUPPLEMENTAL = 256
const DELETE_TIMEOUT_MS = 15_000
const REVIEW_JUDGE_TIMEOUT_MS = 60_000
const REVIEW_JUDGE_MAX_DURATION_MS = 180_000
const QUEUED_GOAL_PAUSE_REASON = '等待执行排队中的 /goal 命令'
const CLEANUP_TIMEOUT_NOTICE_ID = 'opencode-goal-cleanup-timeout'
const CLEANUP_TIMEOUT_NOTICE_TEXT = '清理或创建审查分支会话超时无响应，后续将暂停分支自动审查'
const REVIEW_STEP_TIMEOUT_NOTICE_ID = 'opencode-goal-review-step-timeout'
const REVIEW_STEP_TIMEOUT_NOTICE_TEXT = '审查分支响应超时无响应，已自动停止检查并暂停目标'
const JSONRPC_METHOD_NOT_FOUND = -32601

type ReplayToolState = {
  name: string
  title: string
  status: string
  exitCode: number | null
  input: string
  output: string
  extraMeta: string
  diffs: string[]
}

const GoalMeta = z.object({
  kind: z.enum([
    'start',
    'resume',
    'control',
    'disallowed-model',
    'review-create-wedged',
    'round-steer',
    'defer-image-steer',
    'defer-command-steer',
    'continue-user',
    'native-slash',
    'max-rounds-plain'
  ]),
  requestId: z.string().min(1).optional(),
  objective: z.string().max(MAX_GOAL_OBJECTIVE).optional()
})

const ForkSessionIdOnly = z.looseObject({
  sessionId: z.string().min(1)
})
const ForkConfigsOnly = z.looseObject({
  configOptions: AcpConfigs
})
const ConfigResponse = z.looseObject({
  configOptions: AcpConfigs
})
const TextChunk = z.looseObject({
  sessionUpdate: z.literal('agent_message_chunk'),
  content: z.looseObject({ type: z.literal('text'), text: z.string().optional() }).optional()
})
const ThoughtChunk = z.looseObject({
  sessionUpdate: z.literal('agent_thought_chunk'),
  content: z.looseObject({ type: z.literal('text'), text: z.string().optional() }).optional()
})
const UsageUpdate = z.looseObject({
  sessionUpdate: z.literal('usage_update'),
  cost: z.looseObject({ amount: z.number().nonnegative(), currency: z.string() }).nullish()
})
const ForeignConfigDriftUpdate = z.looseObject({
  sessionUpdate: z.string(),
  currentModeId: z.string().optional(),
  configOptions: AcpConfigs.optional()
})
const PromptResponseShape = z.looseObject({
  stopReason: z.string().optional()
})
const OpenCodeDriverStateSchema = z.union([
  OpenCodeGoalStateSchema,
  z.object({
    orphanCleanupSessionIds: z.array(z.string().min(1)).max(MAX_PENDING_CLEANUPS)
  })
])

function isCompactSlashCommand(text: string, literal: boolean): boolean {
  return !literal && /^\/compact(?:\s|$)/.test(text.trim())
}

type GoalStep =
  | { phase: 'fork'; requestId: string; attempt: 1 | 2 }
  | {
      phase: 'configure-fork'
      forkSessionId: string
      attempt: 1 | 2
      requiredMode: string
      requiredModel: string
      requiredEffort: string | null
      initialMode: string
      initialModel: string
      initialEffort: string | null
      effortEvaluated: boolean
      pendingConfigs: Array<{ requestId: string; configId: string; category: 'mode' | 'model' | 'thought_level'; value: string; sentAt: number | null }>
    }
  | {
      phase: 'judge'
      requestId: string
      forkSessionId: string
      attempt: 1 | 2
      requiredMode: string
      requiredModel: string
      requiredEffort: string | null
      text: string
      sentAt: number | null
      lastActivityAt: number | null
    }
  | { phase: 'continue'; requestId: string; prompt: Array<{ type: 'text'; text: string }> }

type ControlOutcome = { state: ChatTurnState; reply: string | null; error: string | null }

const rpc = (id: string, method: string, params: unknown) => ({ jsonrpc: '2.0', id, method, params })

function isGoalActivity(activity: string | null): boolean {
  return activity === GOAL_CHECKING || Boolean(activity?.startsWith('正在执行目标（'))
}

function isContextOverflowError(message: string): boolean {
  return /context.*(overflow|window|limit|exceed|too\s+long|too\s+large)|prompt\s+is\s+too\s+long|maximum\s+context\s+length/i.test(message)
}

function isMissingSessionError(error: { code: number; message: string }): boolean {
  if (error.code === JSONRPC_METHOD_NOT_FOUND) return false
  return /(?:session|fork)[^.\n]{0,120}(?:not\s*found|does\s*not\s*exist)|unknown\s*session/i.test(error.message)
}

function isNativeOpenCodeSlashCommand(text: string, literal: boolean): boolean {
  return !literal && text.trimStart().startsWith('/') && parseOpenCodeGoalCommand(text, literal) === null
}

export class OpenCodeAcp extends AcpDriver {
  private goal: OpenCodeGoalState | null = null
  private goalStep: GoalStep | null = null
  private pendingControl: ControlOutcome | null = null
  private roundUsedTools = false
  private currentPromptIsNativeSlash = false
  private currentPromptIsCompactSlash = false
  private preserveStallsNextReview = false
  private forkDeleteUnsupported = false
  private readonly failedDeleteForkIds = new Set<string>()
  private goalSeq = 0
  private readonly cleanupForks = new Map<string, { forkSessionId: string; attempts: number; sentAt: number | null; enqueuedAt: number | null }>()
  private readonly pendingReviewCreates = new Map<string, { sentAt: number | null; turnRef: string | null }>()
  private readonly timedOutReviewCreates = new Set<string>()
  private readonly retiredTimedOutReviewCreates = new Set<string>()
  private consecutiveUnansweredReviewCreates = 0
  private readonly timedOutDeletes = new Map<string, string>()
  private readonly abandonedJudges = new Map<string, { forkSessionId: string; turnRef: string | null; cleanupSettledAt: number | null }>()
  private readonly forkCosts = new Map<string, { turnRef: string | null; accountedUsd: number }>()
  private readonly activeCreatedForkIds = new Set<string>()
  private readonly deferredStartupCleanups = new Set<string>()
  private readonly replayedChunks: Array<{ role: 'User' | 'Assistant' | 'Tool'; key?: string; text: string; tool?: ReplayToolState }> = []
  private readonly liveToolSupplemental = new Map<string, ToolSupplementalEvidence>()
  private persistedReplayEvidence: string | undefined = undefined

  constructor(stageId: string, options: ChatStageOptions) {
    super(opencodeDialect, stageId, options)
  }

  private get isForkDeleteBlocked(): boolean {
    return this.forkDeleteUnsupported || this.failedDeleteForkIds.size > 0
  }

  private get isForkDeleteUnrecoverableOrUnretried(): boolean {
    if (this.forkDeleteUnsupported) return true
    if (this.failedDeleteForkIds.size === 0) return false
    for (const failedId of this.failedDeleteForkIds) {
      let retrying = false
      for (const entry of this.cleanupForks.values()) {
        if (entry.forkSessionId === failedId) {
          retrying = true
          break
        }
      }
      if (!retrying) return true
    }
    return false
  }

  private extractCleanupIdsFromState(state: unknown): string[] {
    const parsed = OpenCodeDriverStateSchema.safeParse(state)
    if (!parsed.success) return []
    return 'orphanCleanupSessionIds' in parsed.data
      ? parsed.data.orphanCleanupSessionIds
      : (parsed.data.pendingCleanupSessionIds ?? [])
  }

  mergeCutSessionState(cutState: unknown, fullState: unknown): unknown {
    const fullCleanups = this.extractCleanupIdsFromState(fullState)
    if (fullCleanups.length === 0) return cutState
    const cutParsed = OpenCodeDriverStateSchema.safeParse(cutState)
    if (!cutParsed.success) {
      return { orphanCleanupSessionIds: fullCleanups.slice(0, MAX_PENDING_CLEANUPS) }
    }
    if ('orphanCleanupSessionIds' in cutParsed.data) {
      const merged = [...new Set([...fullCleanups, ...cutParsed.data.orphanCleanupSessionIds])].slice(0, MAX_PENDING_CLEANUPS)
      return { orphanCleanupSessionIds: merged }
    }
    const merged = [...new Set([...fullCleanups, ...(cutParsed.data.pendingCleanupSessionIds ?? [])])].slice(0, MAX_PENDING_CLEANUPS)
    return { ...cutParsed.data, pendingCleanupSessionIds: merged }
  }

  // Implements ChatDriver.sessionState so core persists goal state and any uncleaned review fork IDs across stage restarts.
  sessionState(): unknown {
    const unfinishedForks = this.collectUnfinishedForkSessionIds()
    if (!this.goal) {
      return unfinishedForks.length > 0 ? { orphanCleanupSessionIds: unfinishedForks } : undefined
    }
    const priorEvidence = snapshotPriorGoalEvidence(
      this.items.list(),
      this.mergeReplayWithPriorEvidence(this.goal.priorEvidence, this.sessionReplayEvidence()),
      this.liveToolSupplemental
    )
    const { pendingCleanupSessionIds: _prevCleanups, ...goalWithoutCleanups } = this.goal
    const base: OpenCodeGoalState = {
      ...goalWithoutCleanups,
      ...(priorEvidence ? { priorEvidence } : {}),
      ...(unfinishedForks.length > 0 ? { pendingCleanupSessionIds: unfinishedForks } : {})
    }
    return base.status === 'active'
      ? { ...base, status: 'paused' as const, reason: base.reason ?? '会话已重开' }
      : base
  }

  override apply(record: ChatRecord): void {
    if (record.dir === 'driver') {
      const restored = OpenCodeDriverStateSchema.safeParse(record.state)
      if (restored.success) {
        if ('orphanCleanupSessionIds' in restored.data) {
          for (const forkId of restored.data.orphanCleanupSessionIds) {
            this.trackCreatedForkId(forkId)
            if (this.deferredStartupCleanups.size < MAX_PENDING_CLEANUPS) {
              this.deferredStartupCleanups.add(forkId)
            }
          }
        } else {
          for (const forkId of restored.data.pendingCleanupSessionIds ?? []) {
            this.trackCreatedForkId(forkId)
            if (this.deferredStartupCleanups.size < MAX_PENDING_CLEANUPS) {
              this.deferredStartupCleanups.add(forkId)
            }
          }
          this.goal = restored.data.status === 'active'
            ? { ...restored.data, status: 'paused', reason: restored.data.reason ?? '会话已重开' }
            : restored.data
        }
        this.drainDeferredStartupCleanups('at' in record && typeof record.at === 'number' ? record.at : null)
      }
      return
    }
    if (record.dir === 'in') {
      const replayChunk = z.looseObject({
        _meta: z.looseObject({
          [OPENCODE_REPLAY_CHUNK_META]: z.unknown().optional()
        }).optional()
      }).safeParse(record.frame).data?._meta?.[OPENCODE_REPLAY_CHUNK_META]
      if (replayChunk !== undefined) {
        this.onSessionReplayUpdate(replayChunk)
      }
      const persisted = z.looseObject({
        id: z.union([z.literal('opencode-session'), z.literal('opencode-session-load')]),
        _meta: z.looseObject({
          [OPENCODE_REPLAY_EVIDENCE_META]: z.string().max(40_256).optional()
        }).optional()
      }).safeParse(record.frame)
      const savedEvidence = persisted.data?._meta?.[OPENCODE_REPLAY_EVIDENCE_META]
      if (savedEvidence) this.persistedReplayEvidence = savedEvidence
      if (this.isSessionSetup) {
        const liveToolUpdate = z.looseObject({
          method: z.literal('session/update'),
          params: z.looseObject({
            sessionId: z.string().optional(),
            update: z.looseObject({
              sessionUpdate: z.string(),
              toolCallId: z.string().optional(),
              rawOutput: z.unknown().optional()
            })
          })
        }).safeParse(record.frame)
        if (
          liveToolUpdate.success &&
          (!liveToolUpdate.data.params.sessionId || !this.sessionId || liveToolUpdate.data.params.sessionId === this.sessionId) &&
          (liveToolUpdate.data.params.update.sessionUpdate === 'tool_call' || liveToolUpdate.data.params.update.sessionUpdate === 'tool_call_update') &&
          liveToolUpdate.data.params.update.toolCallId
        ) {
          this.recordLiveToolSupplemental(liveToolUpdate.data.params.update.toolCallId, liveToolUpdate.data.params.update.rawOutput)
        }
      }
    }
    if ('at' in record && typeof record.at === 'number' && record.dir !== 'exit') {
      this.expireUnresponsiveInternals(record.at)
    }
    if (record.dir === 'exit') {
      // Snapshot session/load replay evidence and unfinished review fork IDs BEFORE clearing in-memory buffers on exit.
      const exitPriorEvidence = this.goal
        ? snapshotPriorGoalEvidence(
            this.items.list(),
            this.mergeReplayWithPriorEvidence(this.goal.priorEvidence, this.sessionReplayEvidence()),
            this.liveToolSupplemental
          )
        : undefined
      const unfinishedForks = this.collectUnfinishedForkSessionIds()
      this.deferredStartupCleanups.clear()
      for (const forkId of unfinishedForks) {
        this.trackCreatedForkId(forkId)
        this.deferredStartupCleanups.add(forkId)
      }
      this.dropPendingConfigRequests(this.goalStep)
      this.goalStep = null
      this.pendingControl = null
      this.currentPromptIsNativeSlash = false
      this.preserveStallsNextReview = false
      this.forkDeleteUnsupported = false
      this.failedDeleteForkIds.clear()
      this.cleanupForks.clear()
      this.pendingReviewCreates.clear()
      for (const timedOutId of this.timedOutReviewCreates) {
        this.dropInternalRequest(timedOutId)
      }
      this.timedOutReviewCreates.clear()
      for (const timedOutDelId of this.timedOutDeletes.keys()) {
        this.dropInternalRequest(timedOutDelId)
      }
      this.timedOutDeletes.clear()
      this.replayedChunks.length = 0
      this.liveToolSupplemental.clear()
      this.persistedReplayEvidence = undefined
      for (const abandoned of this.abandonedJudges.values()) {
        this.unpinSettledTurn(abandoned.turnRef)
      }
      this.abandonedJudges.clear()
      for (const costEntry of this.forkCosts.values()) {
        this.unpinSettledTurn(costEntry.turnRef)
      }
      this.forkCosts.clear()
      if (this.goal) {
        const { pendingCleanupSessionIds: _prev, ...restGoal } = this.goal
        this.goal = {
          ...restGoal,
          ...(exitPriorEvidence ? { priorEvidence: exitPriorEvidence } : {}),
          ...(unfinishedForks.length > 0 ? { pendingCleanupSessionIds: unfinishedForks } : {}),
          ...(restGoal.status === 'active' ? { status: 'paused', reason: '进程已退出' } : {})
        }
      }
      this.clearGoalActivity()
    }
    super.apply(record)
    if (record.dir !== 'exit') {
      this.drainDeferredStartupCleanups('at' in record && typeof record.at === 'number' ? record.at : null)
    }
  }

  private drainDeferredStartupCleanups(eventAt: number | null): void {
    if (!this.ready() || this.isExited || this.deferredStartupCleanups.size === 0) return
    if (!this.supportsSessionDelete || this.isForkDeleteBlocked) {
      // Keep unconfirmed fork IDs in activeCreatedForkIds so sessionState() retains them for a later reopened process.
      this.deferredStartupCleanups.clear()
      return
    }
    for (const forkId of [...this.deferredStartupCleanups]) {
      this.deferredStartupCleanups.delete(forkId)
      this.enqueueForkDelete(forkId, 1, eventAt)
    }
  }

  override logged(frame: unknown): unknown | null {
    // Persist bounded session/load replay updates as non-UI internal log records BEFORE ChatHost advances stream offset,
    // so a core restart mid-session/load never loses already-consumed replay evidence while keeping chat UI free of duplicates.
    if (!this.isSessionSetup) {
      const preSetupUpdate = z.looseObject({
        method: z.literal('session/update'),
        params: z.looseObject({
          sessionId: z.string(),
          update: z.looseObject({ sessionUpdate: z.string() })
        })
      }).safeParse(frame)
      const rawUpdate = preSetupUpdate.data?.params.update
      if (rawUpdate && ['user_message_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update'].includes(rawUpdate.sessionUpdate)) {
        return {
          jsonrpc: '2.0',
          _meta: {
            [OPENCODE_REPLAY_CHUNK_META]: this.compactReplayUpdateForLog(rawUpdate)
          }
        }
      }
    }
    const kept = super.logged(frame)
    if (kept === null || typeof kept !== 'object') return kept
    const opened = z.looseObject({
      id: z.union([z.literal('opencode-session'), z.literal('opencode-session-load')]),
      result: z.unknown(),
      _meta: z.record(z.string(), z.unknown()).optional()
    }).safeParse(kept)
    if (!opened.success || 'error' in kept) return kept
    const replayEvidence = this.formatSessionReplayEvidence()
    if (!replayEvidence) return kept
    return {
      ...kept,
      _meta: {
        ...opened.data._meta,
        [OPENCODE_REPLAY_EVIDENCE_META]: replayEvidence
      }
    }
  }

  private activeReviewStepDeadline(): number | null {
    const step = this.goalStep
    if (!step) return null
    if (step.phase === 'configure-fork') {
      const activeCfg = step.pendingConfigs[0]
      return activeCfg?.sentAt != null ? activeCfg.sentAt + DELETE_TIMEOUT_MS : null
    }
    if (step.phase === 'judge') {
      if (step.sentAt == null) return null
      const idleDue = (step.lastActivityAt ?? step.sentAt) + REVIEW_JUDGE_TIMEOUT_MS
      const hardDue = step.sentAt + REVIEW_JUDGE_MAX_DURATION_MS
      return Math.min(idleDue, hardDue)
    }
    return null
  }

  private earliestCleanupOrCreateDeadline(): number | null {
    let earliest: number | null = null
    for (const entry of this.cleanupForks.values()) {
      const startedAt = entry.sentAt ?? entry.enqueuedAt
      if (startedAt !== null) {
        const due = startedAt + DELETE_TIMEOUT_MS
        earliest = earliest === null ? due : Math.min(earliest, due)
      }
    }
    for (const entry of this.pendingReviewCreates.values()) {
      if (entry.sentAt !== null) {
        const due = entry.sentAt + DELETE_TIMEOUT_MS
        earliest = earliest === null ? due : Math.min(earliest, due)
      }
    }
    return earliest
  }

  nextWakeAt(): number | null {
    if (this.isExited) return null
    let earliest = this.earliestCleanupOrCreateDeadline()
    const stepDue = this.activeReviewStepDeadline()
    if (stepDue !== null) {
      earliest = earliest === null ? stepDue : Math.min(earliest, stepDue)
    }
    for (const entry of this.abandonedJudges.values()) {
      if (entry.cleanupSettledAt !== null) {
        const due = entry.cleanupSettledAt + DELETE_TIMEOUT_MS
        earliest = earliest === null ? due : Math.min(earliest, due)
      }
    }
    return earliest
  }

  wakeNote(at: number): { id?: string; level: 'info' | 'warning' | 'error'; text: string } | null {
    if (this.isExited) return null
    const cleanupDue = this.earliestCleanupOrCreateDeadline()
    if (cleanupDue !== null && at >= cleanupDue) {
      return {
        id: CLEANUP_TIMEOUT_NOTICE_ID,
        level: 'warning',
        text: CLEANUP_TIMEOUT_NOTICE_TEXT
      }
    }
    const stepDue = this.activeReviewStepDeadline()
    if (stepDue !== null && at >= stepDue) {
      return {
        id: REVIEW_STEP_TIMEOUT_NOTICE_ID,
        level: 'warning',
        text: REVIEW_STEP_TIMEOUT_NOTICE_TEXT
      }
    }
    return null
  }

  wakeHousekeeping(at: number): void {
    this.expireSilentAbandonedJudges(at)
  }

  override due(): unknown[] {
    const base = super.due()
    if (!this.ready() || this.isExited) return base
    const extra: unknown[] = []

    for (const [requestId, entry] of this.cleanupForks) {
      if (!this.hasRequestInFlight(requestId)) {
        extra.push(rpc(requestId, 'session/delete', { sessionId: entry.forkSessionId }))
      }
    }

    const step = this.goalStep
    if (!step || this.isStoppingTurn || !this.sessionId) return [...base, ...extra]

    if (step.phase === 'fork') {
      // Open a brand-new review session via session/new (never session/fork) so session.permissions starts empty
      // and never inherits parent session allow rules over antumi-goal-review's wildcard deny.
      // Serialize both in-flight review session creations and prior review session deletions before opening a new one.
      if (
        !this.hasRequestInFlight(step.requestId) &&
        this.pendingReviewCreates.size === 0 &&
        this.timedOutReviewCreates.size === 0 &&
        this.cleanupForks.size === 0 &&
        !this.isForkDeleteBlocked
      ) {
        extra.push(rpc(step.requestId, 'session/new', { cwd: this.stageOptions.cwd, mcpServers: [] }))
      }
    } else if (step.phase === 'configure-fork') {
      const next = step.pendingConfigs[0]
      if (next && !this.hasRequestInFlight(next.requestId)) {
        extra.push(rpc(next.requestId, 'session/set_config_option', { sessionId: step.forkSessionId, configId: next.configId, value: next.value }))
      }
    } else if (step.phase === 'judge' && this.goal) {
      if (!this.hasRequestInFlight(step.requestId)) {
        const evidence = formatGoalConversationEvidence(
          this.items.list(),
          this.mergeReplayWithPriorEvidence(this.goal.priorEvidence, this.sessionReplayEvidence()),
          undefined,
          this.liveToolSupplemental
        )
        extra.push(rpc(step.requestId, 'session/prompt', { sessionId: step.forkSessionId, prompt: [{ type: 'text', text: buildGoalJudgePrompt(this.goal.objective, evidence) }] }))
      }
    } else if (step.phase === 'continue') {
      if (!this.hasRequestInFlight(step.requestId)) {
        extra.push(rpc(step.requestId, 'session/prompt', { sessionId: this.sessionId, prompt: step.prompt }))
      }
    }

    return [...base, ...extra]
  }

  private wrapBaseSendWithGoalMeta(baseOut: ChatOutgoing, kind: z.infer<typeof GoalMeta>['kind']): ChatOutgoing {
    const parsedLogged = z.looseObject({
      id: z.union([z.string(), z.number()]),
      method: z.string(),
      params: z.looseObject({ _meta: z.record(z.string(), z.unknown()).optional() })
    }).safeParse(baseOut.logged)
    if (!parsedLogged.success) return baseOut
    return {
      wire: baseOut.wire,
      logged: rpc(String(parsedLogged.data.id), parsedLogged.data.method, {
        ...parsedLogged.data.params,
        _meta: { ...parsedLogged.data.params._meta, [OPENCODE_GOAL_META]: { kind } }
      })
    }
  }

  override send(text: string, images: readonly ChatImageFile[] = [], references?: readonly ChatReference[], literalSlashPrompt?: boolean): ChatOutgoing {
    const literal = this.isLiteralSlash(text, references, literalSlashPrompt)
    const command = parseOpenCodeGoalCommand(text, literal)
    if (!command) {
      if (this.goal?.status === 'active' && this.ready() && this.sessionId && !this.hasOpenTurn() && !this.isChangingOptions()) {
        if (isNativeOpenCodeSlashCommand(text, literal)) {
          return this.wrapBaseSendWithGoalMeta(super.send(text, images, references, literalSlashPrompt), 'native-slash')
        }
        // Record max-rounds pause in logged _meta so ChatLog replay deterministically applies the pause inside onUserPromptSent.
        if (this.goal.rounds >= this.goal.maxRounds) {
          return this.wrapBaseSendWithGoalMeta(super.send(text, images, references, literalSlashPrompt), 'max-rounds-plain')
        }
        if (images.length && !this.supportsImageInput()) throw new Rejection('chat-images-unsupported', '此 OpenCode CLI 不支持图片输入')
        const promptId = this.promptRequestId()
        if (this.hasDisallowedProviderModel()) {
          return {
            wire: rpc(promptId, 'authenticate', { methodId: 'opencode-login' }),
            logged: rpc(promptId, 'session/prompt', {
              sessionId: this.sessionId,
              prompt: [{ type: 'text', text }],
              _meta: { [OPENCODE_GOAL_META]: { kind: 'disallowed-model' } }
            })
          }
        }
        if (this.consecutiveUnansweredReviewCreates >= 2) {
          return {
            wire: rpc(promptId, 'authenticate', { methodId: 'opencode-login' }),
            logged: rpc(promptId, 'session/prompt', {
              sessionId: this.sessionId,
              prompt: [{ type: 'text', text }],
              _meta: { [OPENCODE_GOAL_META]: { kind: 'review-create-wedged' } }
            })
          }
        }
        const turnTag = `${this.currentStageId}:${promptId}`
        const header = buildGoalContinuationPrompt(this.goal.objective, [
          'Address the user message below while continuing toward the goal.',
          `Turn ref: ${turnTag}`
        ])
        const wire = this.composeExpandedPromptWire(promptId, `${header}\n\n${text}`, images)
        const logged = rpc(promptId, 'session/prompt', {
          sessionId: this.sessionId,
          prompt: [
            { type: 'text', text },
            ...images.map((image) => ({ type: 'image', mimeType: image.mime, data: '' }))
          ],
          _meta: {
            ...(literal ? { [ACP_LITERAL_PROMPT]: true } : {}),
            [OPENCODE_GOAL_META]: { kind: 'continue-user', requestId: turnTag }
          }
        })
        return { wire, logged }
      }
      return super.send(text, images, references, literalSlashPrompt)
    }

    if (!this.ready() || !this.sessionId) throw new Rejection('chat-starting', 'OpenCode 尚未就绪')
    if (this.hasOpenTurn()) throw new Rejection('chat-busy', 'OpenCode 正在处理上一条消息')
    if (this.isChangingOptions()) throw new Rejection('chat-option-changing', '请等待 OpenCode 确认配置变更')
    if (images.length && !this.supportsImageInput()) throw new Rejection('chat-images-unsupported', '此 OpenCode CLI 不支持图片输入')

    const promptId = this.promptRequestId()
    const turnTag = `${this.currentStageId}:${promptId}`
    if (command.kind === 'start' || (command.kind === 'resume' && this.goal?.status === 'paused')) {
      if (this.hasDisallowedProviderModel()) {
        return {
          wire: rpc(promptId, 'authenticate', { methodId: 'opencode-login' }),
          logged: rpc(promptId, 'session/prompt', {
            sessionId: this.sessionId,
            prompt: [{ type: 'text', text }],
            _meta: {
              [OPENCODE_GOAL_META]: {
                kind: 'disallowed-model',
                ...(command.kind === 'start' ? { objective: command.objective } : {})
              }
            }
          })
        }
      }
      if (this.consecutiveUnansweredReviewCreates >= 2) {
        return {
          wire: rpc(promptId, 'authenticate', { methodId: 'opencode-login' }),
          logged: rpc(promptId, 'session/prompt', {
            sessionId: this.sessionId,
            prompt: [{ type: 'text', text }],
            _meta: {
              [OPENCODE_GOAL_META]: {
                kind: 'review-create-wedged',
                ...(command.kind === 'start' ? { objective: command.objective } : {})
              }
            }
          })
        }
      }
    }
    if (command.kind === 'start') {
      const wire = this.composeExpandedPromptWire(promptId, buildGoalKickoffPrompt(command.objective, turnTag), images)
      const logged = rpc(promptId, 'session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text }],
        _meta: { [OPENCODE_GOAL_META]: { kind: 'start', requestId: turnTag } }
      })
      return { wire, logged }
    }
    if (command.kind === 'resume' && this.goal?.status === 'paused') {
      const wire = this.composeExpandedPromptWire(promptId, buildGoalResumePrompt(this.goal.objective, turnTag), images)
      const logged = rpc(promptId, 'session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text }],
        _meta: { [OPENCODE_GOAL_META]: { kind: 'resume', requestId: turnTag } }
      })
      return { wire, logged }
    }

    // Local /goal control and validation commands use OpenCode's no-op authenticate RPC so the log and turn lifecycle stay synchronous without creating a provider user message.
    return {
      wire: rpc(promptId, 'authenticate', { methodId: 'opencode-login' }),
      logged: rpc(promptId, 'session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text }],
        _meta: { [OPENCODE_GOAL_META]: { kind: 'control' } }
      })
    }
  }

  override steer(text: string, images: readonly ChatImageFile[] = [], references?: readonly ChatReference[], literalSlashPrompt?: boolean): ChatOutgoing {
    const literal = this.isLiteralSlash(text, references, literalSlashPrompt)
    const command = parseOpenCodeGoalCommand(text, literal)
    const nativeSlash = isNativeOpenCodeSlashCommand(text, literal)
    const localControl = command?.kind === 'pause' || command?.kind === 'clear' || command?.kind === 'status'
    // OpenCode's _session/steering bypasses slash-command/compaction dispatch during an active work turn,
    // so defer native slash commands to the turn boundary alongside deferred /goal commands.
    const deferredGoalCommand = command?.kind === 'resume' || command?.kind === 'too-long' || ((command?.kind === 'start' || nativeSlash) && this.goalStep === null)
    const roundBoundary = !localControl && !deferredGoalCommand && this.goalStep !== null
    if (!localControl && !deferredGoalCommand && !roundBoundary) {
      return super.steer(text, images, references, literalSlashPrompt)
    }

    // In-turn local /goal control rides on ACP steering; pre-2.3 OpenCode without steering requires stopping the turn first.
    const spec = this.activeSteerSpec()
    if (!spec) throw new Rejection('chat-no-steer', 'OpenCode ACP 不支持向正在执行的回合追加消息')
    if (!this.canSteer() || !this.sessionId) throw new Rejection('chat-no-steer', '没有可以追加消息的回合')
    if (images.length && !this.supportsImageInput()) throw new Rejection('chat-images-unsupported', '此 OpenCode CLI 不支持图片输入')

    const id = this.steerRequestId()
    const steerTag = `${this.currentStageId}:${id}`
    const expandedCandidate = command?.kind === 'start'
      ? buildGoalKickoffPrompt(command.objective, steerTag)
      : (!isNativeOpenCodeSlashCommand(text, literal) && this.goal?.status === 'active')
        ? `${buildGoalContinuationPrompt(this.goal.objective, ['Address the user message below while continuing toward the goal.', `Turn ref: ${steerTag}`])}\n\n${text}`
        : text
    if ((roundBoundary || command?.kind === 'start') && images.length === 0) {
      this.assertOutgoingWireSize(rpc(id, 'session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: expandedCandidate }]
      }))
    } else if ((roundBoundary || command?.kind === 'start') && images.length > 0) {
      this.assertOutgoingWireSize(this.composeExpandedPromptWire(id, expandedCandidate, images))
    }

    const goalMeta = localControl
      ? { kind: 'control' as const }
      : deferredGoalCommand
        ? { kind: 'defer-command-steer' as const }
        : images.length > 0
          ? { kind: 'defer-image-steer' as const }
          : { kind: 'round-steer' as const, requestId: steerTag }
    const metadata = {
      ...spec.meta,
      ...(literal ? { [ACP_LITERAL_PROMPT]: true } : {}),
      [OPENCODE_GOAL_META]: goalMeta
    }
    return {
      wire: rpc(id, 'authenticate', { methodId: 'opencode-login' }),
      logged: rpc(id, spec.method, { sessionId: this.sessionId, [spec.key]: [{ type: 'text', text }], _meta: metadata })
    }
  }

  override interrupt(): unknown[] {
    if (!this.hasOpenTurn()) throw new Rejection('chat-idle', '没有正在执行的回合')
    const step = this.goalStep
    if (step?.phase === 'judge' && this.hasRequestInFlight(step.requestId)) {
      return this.cancelSessionFrames([step.forkSessionId])
    }
    return super.interrupt()
  }

  protected override resolveSteerOutcome(
    entry: { turnRef: string | null; text?: string; literalSlashPrompt?: boolean; references?: readonly ChatReference[]; meta?: Record<string, unknown> },
    _result: unknown,
    at: number
  ): string | null | undefined {
    const meta = GoalMeta.safeParse(entry.meta?.[OPENCODE_GOAL_META]).data
    if (!meta) return undefined
    if (!this.hasOpenTurn() || !entry.turnRef || entry.turnRef !== this.activeTurnRef()) {
      return '这一轮刚好结束了'
    }
    if (meta.kind === 'defer-command-steer') {
      const steerText = entry.text ?? ''
      const steerLiteral = this.isLiteralSlash(steerText, entry.references, entry.literalSlashPrompt)
      return isNativeOpenCodeSlashCommand(steerText, steerLiteral)
        ? '当前回合结束后执行该斜杠命令'
        : '当前回合结束后执行该 /goal 命令'
    }

    if (meta.kind === 'round-steer' || meta.kind === 'defer-image-steer') {
      if (!this.goalStep) {
        return this.goal?.status === 'active' ? '正在执行下一轮' : '这一轮刚好结束了'
      }
      if (this.goalStep.phase === 'continue') {
        return '正在发送上一条补充消息'
      }

      const text = entry.text ?? ''
      const literal = this.isLiteralSlash(text, entry.references, entry.literalSlashPrompt)
      const cmd = parseOpenCodeGoalCommand(text, literal)
      const isNativeSlash = isNativeOpenCodeSlashCommand(text, literal)
      if (!cmd && !isNativeSlash && this.goal?.status === 'active' && this.goal.rounds >= this.goal.maxRounds) {
        this.retireActiveReviewFork(at)
        this.goal = { ...this.goal, status: 'paused', reason: `已达到最大轮数上限（${this.goal.maxRounds} 轮）` }
        this.clearGoalActivity()
        this.items.notice('warning', `目标已暂停：已达到最大轮数上限（${this.goal.maxRounds} 轮），可发送 /goal resume 继续执行`, at)
        this.finishOpenTurn('completed', null, at)
        return '已达到目标最大轮数上限'
      }
    }

    if (meta.kind === 'defer-image-steer') {
      // Hand image-bearing steers through ChatQueue + AttachmentStore so image bytes never enter ChatLog.
      this.retireActiveReviewFork(at)
      this.clearGoalActivity()
      this.finishOpenTurn('completed', null, at)
      return '带图片的消息将在本轮检查后发送'
    }
    return meta.kind === 'control' || meta.kind === 'round-steer' ? null : undefined
  }

  protected override onCancelSent(frame: { params?: unknown }, at: number): void {
    const cancelledSession = z.looseObject({ sessionId: z.string().optional() }).safeParse(frame.params).data?.sessionId
    if (cancelledSession && this.sessionId && cancelledSession !== this.sessionId) return
    this.currentPromptIsNativeSlash = false
    this.currentPromptIsCompactSlash = false
    this.preserveStallsNextReview = false
    if (this.goal?.status === 'active') {
      this.goal = { ...this.goal, status: 'paused', reason: '用户已停止执行' }
    }
    this.clearGoalActivity()
    const step = this.goalStep
    if (!step) return
    if (step.phase === 'judge' && this.hasRequestInFlight(step.requestId)) {
      this.abandonActiveJudge(step, false, at)
    } else if (step.phase === 'configure-fork' || step.phase === 'judge') {
      this.dropPendingConfigRequests(step)
      this.enqueueForkDelete(step.forkSessionId, 1, at)
    }
    this.goalStep = null
    this.finishOpenTurn('interrupted', null, at)
  }

  protected override isInternalRequestId(id: string | number): boolean {
    return String(id).startsWith(INTERNAL_PREFIX)
  }

  protected override isInternalRequestKey(key: string): boolean {
    return key.startsWith(`string:${INTERNAL_PREFIX}`)
  }

  protected override onToolCall(): void {
    this.roundUsedTools = true
  }

  protected override onUserPromptSent(text: string, ref: string, literal: boolean, at: number, promptMeta?: Record<string, unknown>): void {
    if (isCompactSlashCommand(text, literal)) {
      // OpenCode ACP executes /compact as a compaction operation without storing a user message.
      this.deletePlacement(ref)
    }
    const meta = GoalMeta.safeParse(promptMeta?.[OPENCODE_GOAL_META]).data
    if (!meta) return
    if (meta.kind === 'max-rounds-plain') {
      this.goalStep = null
      this.pendingControl = null
      this.currentPromptIsNativeSlash = false
      this.preserveStallsNextReview = false
      if (this.goal?.status === 'active') {
        const maxRounds = this.goal.maxRounds
        this.goal = { ...this.goal, status: 'paused', reason: `已达到最大轮数上限（${maxRounds} 轮）` }
        this.clearGoalActivity()
        this.items.notice('warning', `目标已暂停：已达到最大轮数上限（${maxRounds} 轮），可发送 /goal resume 继续执行`, at)
      }
      return
    }
    if (meta.kind === 'disallowed-model') {
      this.deletePlacement(ref)
      this.goalStep = null
      this.currentPromptIsNativeSlash = false
      this.currentPromptIsCompactSlash = false
      this.preserveStallsNextReview = false
      const reason = '当前会话模型不在所选服务商允许列表中'
      if (meta.objective) {
        this.goal = {
          id: `goal:${ref}`,
          objective: meta.objective,
          status: 'paused',
          rounds: 0,
          maxRounds: MAX_GOAL_ROUNDS,
          stalls: 0,
          reason
        }
      } else if (this.goal) {
        this.goal = { ...this.goal, status: 'paused', reason }
      }
      this.clearGoalActivity()
      this.pendingControl = {
        state: 'failed',
        reply: null,
        error: '当前会话模型不在所选服务商允许列表中，请先切换回允许的模型后再执行 /goal'
      }
      return
    }
    if (meta.kind === 'review-create-wedged') {
      this.deletePlacement(ref)
      this.goalStep = null
      this.currentPromptIsNativeSlash = false
      this.currentPromptIsCompactSlash = false
      this.preserveStallsNextReview = false
      const reason = '审查会话创建连续超时无响应'
      if (meta.objective) {
        this.goal = {
          id: `goal:${ref}`,
          objective: meta.objective,
          status: 'paused',
          rounds: 0,
          maxRounds: MAX_GOAL_ROUNDS,
          stalls: 0,
          reason
        }
      } else if (this.goal) {
        this.goal = { ...this.goal, status: 'paused', reason }
      }
      this.clearGoalActivity()
      this.pendingControl = {
        state: 'failed',
        reply: null,
        error: '审查会话创建连续超时无响应，为避免重复消耗模型调用，请先停止或重开当前会话后再执行 /goal'
      }
      return
    }
    if (meta.kind === 'native-slash') {
      this.goalStep = null
      this.pendingControl = null
      this.currentPromptIsNativeSlash = true
      this.currentPromptIsCompactSlash = isCompactSlashCommand(text, literal)
      this.preserveStallsNextReview = this.currentPromptIsCompactSlash
      this.roundUsedTools = true
      return
    }
    if (meta.kind === 'continue-user') {
      this.goalStep = null
      this.pendingControl = null
      this.currentPromptIsNativeSlash = false
      this.preserveStallsNextReview = false
      this.roundUsedTools = false
      if (this.goal?.status === 'active') {
        const header = buildGoalContinuationPrompt(this.goal.objective, [
          'Address the user message below while continuing toward the goal.',
          meta.requestId ? `Turn ref: ${meta.requestId}` : undefined
        ])
        this.setPlacementExpandedText(ref, `${header}\n\n${text}`)
        this.markStartNoted()
        this.setStageActivity(`正在执行目标（第 ${this.goal.rounds + 1}/${this.goal.maxRounds} 轮）`)
      }
      return
    }

    const command = parseOpenCodeGoalCommand(text, literal)
    if (!command) return

    this.goalStep = null
    this.pendingControl = null
    this.currentPromptIsNativeSlash = false
    this.currentPromptIsCompactSlash = false
    this.preserveStallsNextReview = false

    if (meta.kind === 'start' && command.kind === 'start') {
      this.retryTransientFailedDeletes(at)
      this.retireTimedOutReviewCreates()
      this.setPlacementExpandedText(ref, buildGoalKickoffPrompt(command.objective, meta.requestId))
      this.markStartNoted()
      this.goal = {
        id: `goal:${ref}`,
        objective: command.objective,
        status: 'active',
        rounds: 0,
        maxRounds: MAX_GOAL_ROUNDS,
        stalls: 0
      }
      this.roundUsedTools = false
      this.setStageActivity(`正在执行目标（第 1/${MAX_GOAL_ROUNDS} 轮）`)
      return
    }

    if (meta.kind === 'resume' && command.kind === 'resume' && this.goal?.status === 'paused') {
      this.retryTransientFailedDeletes(at)
      this.retireTimedOutReviewCreates()
      this.setPlacementExpandedText(ref, buildGoalResumePrompt(this.goal.objective, meta.requestId))
      this.markStartNoted()
      this.goal = {
        id: this.goal.id,
        objective: this.goal.objective,
        status: 'active',
        rounds: 0,
        maxRounds: this.goal.maxRounds,
        stalls: 0,
        ...(this.goal.priorEvidence ? { priorEvidence: this.goal.priorEvidence } : {}),
        ...(this.goal.pendingCleanupSessionIds?.length ? { pendingCleanupSessionIds: this.goal.pendingCleanupSessionIds } : {})
      }
      this.roundUsedTools = false
      this.setStageActivity(`正在执行目标（第 1/${this.goal.maxRounds} 轮）`)
      return
    }

    // Local control and validation turns send no user prompt to OpenCode, so exclude them from rewind placement.
    this.deletePlacement(ref)

    if (command.kind === 'resume') {
      this.pendingControl = { state: 'completed', reply: '当前没有已暂停的目标可继续。\n' + GOAL_USAGE, error: null }
      return
    }

    if (command.kind === 'pause') {
      if (this.goal?.status === 'active' || (this.goal?.status === 'paused' && this.goal.reason === QUEUED_GOAL_PAUSE_REASON)) {
        this.goal = { ...this.goal, status: 'paused', reason: '用户已暂停目标' }
        this.clearGoalActivity()
        this.pendingControl = { state: 'completed', reply: `已暂停目标：${this.goal.objective}`, error: null }
      } else {
        this.pendingControl = { state: 'completed', reply: '当前没有正在进行的目标可暂停。', error: null }
      }
      return
    }

    if (command.kind === 'clear') {
      if (this.goal) {
        const cleared = this.goal.objective
        this.goal = null
        this.clearGoalActivity()
        this.pendingControl = { state: 'completed', reply: `已清除目标：${cleared}`, error: null }
      } else {
        this.pendingControl = { state: 'completed', reply: '当前没有已设置的目标。', error: null }
      }
      return
    }

    if (command.kind === 'too-long') {
      this.pendingControl = {
        state: 'failed',
        reply: null,
        error: `目标描述不能超过 ${MAX_GOAL_OBJECTIVE} 个字符（当前 ${command.length} 个字符）`
      }
      return
    }

    this.pendingControl = { state: 'completed', reply: describeGoalState(this.goal), error: null }
  }

  protected override onSteerAccepted(
    text: string,
    literal: boolean,
    at: number,
    ref: string,
    steerMeta?: Record<string, unknown>,
    turnRef?: string | null
  ): void {
    const meta = GoalMeta.safeParse(steerMeta?.[OPENCODE_GOAL_META]).data
    if (meta?.kind === 'control' || isCompactSlashCommand(text, literal)) this.deletePlacement(ref)
    if (!this.hasOpenTurn() || !turnRef || turnRef !== this.activeTurnRef()) return

    const command = parseOpenCodeGoalCommand(text, literal)
    if (command?.kind === 'status') {
      this.appendAssistantText(describeGoalState(this.goal), at)
      return
    }
    if (command?.kind === 'pause' || command?.kind === 'clear') {
      if (command.kind === 'pause' && this.goal?.status === 'active') {
        this.goal = { ...this.goal, status: 'paused', reason: '用户已暂停目标' }
      } else if (command.kind === 'clear') {
        this.goal = null
      }
      this.clearGoalActivity()
      this.settleBetweenRoundControl(at)
      return
    }

    if (meta?.kind === 'round-steer' && this.goalStep !== null && this.goalStep.phase !== 'continue') {
      const nativeSlash = isNativeOpenCodeSlashCommand(text, literal)
      if ((command?.kind === 'start' || (!nativeSlash && this.goal?.status === 'active')) && this.hasDisallowedProviderModel()) {
        this.deletePlacement(ref)
        this.retireActiveReviewFork(at)
        const reason = '当前会话模型不在所选服务商允许列表中'
        if (command?.kind === 'start') {
          this.goal = {
            id: `goal:${ref}`,
            objective: command.objective,
            status: 'paused',
            rounds: 0,
            maxRounds: MAX_GOAL_ROUNDS,
            stalls: 0,
            reason
          }
        } else if (this.goal) {
          this.goal = { ...this.goal, status: 'paused', reason }
        }
        this.clearGoalActivity()
        this.items.notice('warning', '目标已暂停：当前会话模型不在所选服务商允许列表中，请切换回允许的模型后发送 /goal resume 继续', at)
        this.finishOpenTurn('completed', null, at)
        return
      }
      this.retireActiveReviewFork(at)
      let promptText = text
      if (command?.kind === 'start') {
        this.retireTimedOutReviewCreates()
        this.goal = {
          id: `goal:${ref}`,
          objective: command.objective,
          status: 'active',
          rounds: 0,
          maxRounds: MAX_GOAL_ROUNDS,
          stalls: 0
        }
        this.currentPromptIsNativeSlash = false
        this.currentPromptIsCompactSlash = false
        this.preserveStallsNextReview = false
        this.roundUsedTools = false
        promptText = buildGoalKickoffPrompt(command.objective, meta.requestId)
        this.setPlacementExpandedText(ref, promptText)
      } else if (nativeSlash) {
        // Native OpenCode slash commands and skills (/compact, /init, custom commands) must start at byte 0 to execute as commands.
        this.currentPromptIsNativeSlash = true
        this.currentPromptIsCompactSlash = isCompactSlashCommand(text, literal)
        this.preserveStallsNextReview = this.currentPromptIsCompactSlash
        this.roundUsedTools = true
        promptText = text
      } else if (this.goal?.status === 'active') {
        this.currentPromptIsNativeSlash = false
        this.currentPromptIsCompactSlash = false
        this.preserveStallsNextReview = false
        this.roundUsedTools = false
        const header = buildGoalContinuationPrompt(this.goal.objective, [
          'Address the user message below while continuing toward the goal.',
          meta.requestId ? `Turn ref: ${meta.requestId}` : undefined
        ])
        promptText = `${header}\n\n${text}`
        this.setPlacementExpandedText(ref, promptText)
      }
      this.goalStep = { phase: 'continue', requestId: this.nextInternalId('continue'), prompt: [{ type: 'text', text: promptText }] }
      if (this.goal?.status === 'active' && !nativeSlash) {
        this.setStageActivity(`正在执行目标（第 ${this.goal.rounds + 1}/${this.goal.maxRounds} 轮）`)
      }
    }
  }

  protected override onForeignSessionUpdate(sessionId: string, update: unknown, at: number): void {
    // Attribute fork cumulative USD cost deltas immediately on usage_update so cancelled or trailing updates are never lost.
    const costUpdate = UsageUpdate.safeParse(update)
    const usd = costUpdate.success && costUpdate.data.cost?.currency === 'USD' ? costUpdate.data.cost.amount : null
    if (usd !== null) {
      const tracked = this.forkCosts.get(sessionId)
      if (tracked && usd > tracked.accountedUsd) {
        const deltaUsd = usd - tracked.accountedUsd
        tracked.accountedUsd = usd
        this.attributeTurnUsage(tracked.turnRef, null, deltaUsd, at)
      }
    }

    const step = this.goalStep
    if ((step?.phase === 'configure-fork' || step?.phase === 'judge') && step.forkSessionId === sessionId) {
      const drift = ForeignConfigDriftUpdate.safeParse(update)
      if (drift.success) {
        if (drift.data.sessionUpdate === 'tool_call') {
          this.retireActiveReviewFork(at)
          this.pauseAndFinishGoal('warning', '目标已暂停：审查分支尝试调用工具已被拦截，可发送 /goal resume 继续', at)
          return
        }
        const pendingModeChange = step.phase === 'configure-fork' && step.pendingConfigs.some((cfg) => cfg.category === 'mode')
        const pendingModelChange = step.phase === 'configure-fork' && step.pendingConfigs.some((cfg) => cfg.category === 'model')
        const pendingThoughtChange = step.phase === 'configure-fork' && (!step.effortEvaluated || step.pendingConfigs.some((cfg) => cfg.category === 'thought_level'))
        if (drift.data.sessionUpdate === 'current_mode_update') {
          const currentMode = drift.data.currentModeId
          const modeAllowed = Boolean(currentMode) && (
            currentMode === step.requiredMode ||
            (step.phase === 'configure-fork' && pendingModeChange && currentMode === step.initialMode)
          )
          if (!modeAllowed) {
            this.retireActiveReviewFork(at)
            this.pauseAndFinishGoal('warning', '目标已暂停：审查分支配置发生意外变更，可发送 /goal resume 继续', at)
            return
          }
        } else if (drift.data.sessionUpdate === 'config_option_update') {
          const opts = drift.data.configOptions
          const modeOpt = opts?.find((entry) => entry.category === 'mode')
          const modelOpt = opts?.find((entry) => entry.category === 'model')
          const thoughtOpt = opts?.find((entry) => entry.category === 'thought_level')
          const modeCatalogOk = Boolean(
            modeOpt &&
            (modeOpt.currentValue === step.requiredMode || valuesOf(modeOpt).some((opt) => opt.value === step.requiredMode))
          )
          const modelCatalogOk = Boolean(
            modelOpt &&
            (modelOpt.currentValue === step.requiredModel || valuesOf(modelOpt).some((opt) => opt.value === step.requiredModel))
          )
          const modeValueOk = Boolean(
            modeOpt &&
            (modeOpt.currentValue === step.requiredMode ||
              (step.phase === 'configure-fork' && pendingModeChange && modeOpt.currentValue === step.initialMode))
          )
          const modelValueOk = Boolean(
            modelOpt &&
            this.isModelAllowedByProvider(modelOpt.currentValue) &&
            (modelOpt.currentValue === step.requiredModel ||
              (step.phase === 'configure-fork' && pendingModelChange && modelOpt.currentValue === step.initialModel))
          )
          const thoughtCatalogOk = step.requiredEffort === null || pendingThoughtChange || Boolean(
            thoughtOpt &&
            (thoughtOpt.currentValue === step.requiredEffort || valuesOf(thoughtOpt).some((opt) => opt.value === step.requiredEffort))
          )
          const thoughtValueOk = step.requiredEffort === null || (
            pendingThoughtChange
              ? (!thoughtOpt || thoughtOpt.currentValue === step.requiredEffort || (step.phase === 'configure-fork' && thoughtOpt.currentValue === step.initialEffort))
              : Boolean(thoughtOpt && thoughtOpt.currentValue === step.requiredEffort)
          )
          if (!opts || !modeCatalogOk || !modelCatalogOk || !modeValueOk || !modelValueOk || !thoughtCatalogOk || !thoughtValueOk) {
            this.retireActiveReviewFork(at)
            this.pauseAndFinishGoal('warning', '目标已暂停：审查分支配置发生意外变更，可发送 /goal resume 继续', at)
            return
          }
        }
      }
    }

    if (this.goalStep?.phase === 'judge' && this.goalStep.forkSessionId === sessionId) {
      const chunk = TextChunk.safeParse(update)
      if (chunk.success && chunk.data.content?.text) {
        this.goalStep.lastActivityAt = at
        this.goalStep.text += chunk.data.content.text
      } else {
        const thought = ThoughtChunk.safeParse(update)
        if (thought.success && thought.data.content?.text) {
          this.goalStep.lastActivityAt = at
        }
      }
    }
  }

  protected override onMalformedForeignSessionUpdate(sessionId: string, rawUpdate: unknown, at: number): void {
    const step = this.goalStep
    if ((step?.phase === 'configure-fork' || step?.phase === 'judge') && step.forkSessionId === sessionId) {
      const kind = typeof rawUpdate === 'object' && rawUpdate !== null ? Reflect.get(rawUpdate, 'sessionUpdate') : undefined
      if (kind === undefined || kind === 'config_option_update' || kind === 'current_mode_update' || kind === 'tool_call') {
        this.retireActiveReviewFork(at)
        this.pauseAndFinishGoal('warning', '目标已暂停：审查分支收到异常状态更新，可发送 /goal resume 继续', at)
      }
    }
  }

  protected override onSessionReplayUpdate(update: unknown): void {
    const parsed = z.looseObject({
      sessionUpdate: z.string(),
      toolCallId: z.string().optional(),
      name: z.string().optional(),
      title: z.string().optional(),
      status: z.string().optional(),
      content: z.unknown().optional(),
      rawInput: z.unknown().optional(),
      rawOutput: z.unknown().optional()
    }).safeParse(update)
    if (!parsed.success) return
    const u = parsed.data
    if (u.sessionUpdate === 'user_message_chunk' || u.sessionUpdate === 'agent_message_chunk') {
      const text = z.looseObject({ text: z.string().optional() }).safeParse(u.content).data?.text ?? ''
      if (!text) return
      const role = u.sessionUpdate === 'user_message_chunk' ? 'User' as const : 'Assistant' as const
      const prev = this.replayedChunks.at(-1)
      if (prev && prev.role === role && !prev.key) {
        prev.text += text
        return
      }
      this.pushReplayChunk({ role, text })
      return
    }
    if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.toolCallId) {
      const existing = this.replayedChunks.find((entry) => entry.key === u.toolCallId)
      const prevTool = existing?.tool
      const rawInputParsed = z.looseObject({ command: z.string().optional(), path: z.string().optional(), filepath: z.string().optional() }).safeParse(u.rawInput).data
      const fallbackTitle = rawInputParsed?.command ?? rawInputParsed?.path ?? rawInputParsed?.filepath
      const name = u.name ?? prevTool?.name ?? 'tool'
      const title = u.title ?? prevTool?.title ?? fallbackTitle ?? u.toolCallId
      const normalizedStatus = u.status === 'completed'
        ? 'done'
        : u.status === 'failed'
          ? 'failed'
          : u.status === 'in_progress' || u.status === 'pending'
            ? 'running'
            : (u.status ?? prevTool?.status ?? 'done')

      let input = prevTool?.input ?? ''
      if (u.rawInput !== undefined) {
        const serialized = typeof u.rawInput === 'string' ? u.rawInput.trim() : JSON.stringify(u.rawInput)
        if (serialized && serialized !== '{}') input = clipMiddle(serialized, 4_000)
      }

      const contentEntries = z.array(z.looseObject({
        type: z.string(),
        content: z.unknown().optional(),
        path: z.string().optional(),
        oldText: z.string().nullish(),
        newText: z.string().optional()
      })).safeParse(u.content).data ?? []
      const textFromContent = contentEntries
        .flatMap((entry) => entry.type === 'content'
          ? [z.looseObject({ text: z.string().optional() }).safeParse(entry.content).data?.text ?? '']
          : [])
        .filter(Boolean)
        .join('\n')
        .trim()
      const diffsFromContent = contentEntries.flatMap((entry) => {
        if (entry.type !== 'diff' || !entry.path) return []
        const normalizedPath = opencodeDialect.normalizePath?.(entry.path) ?? entry.path
        const change = entry.oldText == null ? 'add' : 'update'
        const body = entry.oldText == null
          ? (entry.newText ?? '')
          : `--- old\n${entry.oldText}\n+++ new\n${entry.newText ?? ''}`
        return [`Diff (${change} ${normalizedPath}):\n${clipMiddle(body.trim(), 6_000)}`]
      })

      const rawMeta = z.looseObject({
        exitCode: z.number().int().nullish(),
        error: z.string().optional(),
        output: z.string().optional(),
        metadata: z.looseObject({
          exitCode: z.number().int().nullish(),
          output: z.string().optional()
        }).optional()
      }).safeParse(u.rawOutput).data
      const exitCode = rawMeta?.exitCode ?? rawMeta?.metadata?.exitCode ?? prevTool?.exitCode ?? null
      const extraRaw = this.extractExtraRawOutputFields(u.rawOutput)
      let baseOut = ''
      if (typeof u.rawOutput === 'string') {
        baseOut = textFromContent || u.rawOutput.trim()
      } else {
        const primaryOut = rawMeta?.output?.trim() || rawMeta?.metadata?.output?.trim() || rawMeta?.error?.trim() || ''
        baseOut = textFromContent || primaryOut
        if (!baseOut && !extraRaw && u.rawOutput !== undefined && exitCode == null) {
          const serialized = JSON.stringify(u.rawOutput)
          if (serialized && serialized !== '{}' && serialized !== '{"metadata":{}}') baseOut = serialized
        }
      }
      const output = baseOut ? clipMiddle(baseOut, 12_000) : (prevTool?.output ?? '')
      const extraMeta = this.mergeExtraMetaStrings(prevTool?.extraMeta, extraRaw) ?? ''
      const diffs = diffsFromContent.length > 0 ? diffsFromContent : (prevTool?.diffs ?? [])

      const toolState: ReplayToolState = { name, title, status: normalizedStatus, exitCode, input, output, extraMeta, diffs }
      const exitSuffix = exitCode != null ? `, exitCode=${exitCode}` : ''
      const parts = [`[Tool: ${name} | title: ${title} | status: ${normalizedStatus}${exitSuffix}]`]
      if (input) parts.push(`Input: ${input}`)
      if (output) parts.push(`Output:\n${output}`)
      if (extraMeta && !output.includes(extraMeta)) parts.push(`Metadata: ${extraMeta}`)
      for (const diff of diffs) parts.push(diff)
      const summary = parts.join('\n')
      if (existing) {
        existing.tool = toolState
        existing.text = summary
      } else {
        this.pushReplayChunk({ role: 'Tool', key: u.toolCallId, text: summary, tool: toolState })
      }
    }
  }

  protected override onInternalRequestSent(frame: { id?: string | number; method?: string }, at: number): void {
    const id = frame.id !== undefined ? String(frame.id) : ''
    if (id.startsWith(`${INTERNAL_PREFIX}fork-`)) {
      this.pendingReviewCreates.set(id, { sentAt: at, turnRef: this.activeTurnRef() })
      return
    }
    if (id.startsWith(`${INTERNAL_PREFIX}delete-`)) {
      const cleanup = this.cleanupForks.get(id)
      if (cleanup && cleanup.sentAt === null) cleanup.sentAt = at
      return
    }
    if (id.startsWith(`${INTERNAL_PREFIX}cfg-`) && this.goalStep?.phase === 'configure-fork') {
      const cfg = this.goalStep.pendingConfigs.find((entry) => entry.requestId === id)
      if (cfg && cfg.sentAt === null) cfg.sentAt = at
      return
    }
    if (id.startsWith(`${INTERNAL_PREFIX}judge-`) && this.goalStep?.phase === 'judge' && this.goalStep.requestId === id) {
      if (this.goalStep.sentAt === null) this.goalStep.sentAt = at
      this.goalStep.lastActivityAt = at
      return
    }
    if (this.goalStep?.phase === 'continue' && this.goalStep.requestId === id) {
      this.goalStep = null
      this.rebindTurnRequest(id, at)
    }
  }

  protected override onTurnPromptEnding(state: ChatTurnState, error: string | null, at: number): void {
    // Local /goal control & status turns ride on authenticate; an RPC error there fails only the query without pausing an active goal.
    if (this.pendingControl) {
      this.pendingControl = null
      return
    }
    const step = this.goalStep
    if (step?.phase === 'judge' && this.hasRequestInFlight(step.requestId)) {
      this.abandonActiveJudge(step, true, at)
    } else if (step && (step.phase === 'configure-fork' || step.phase === 'judge')) {
      this.dropPendingConfigRequests(step)
      this.enqueueForkDelete(step.forkSessionId, 1, at)
    }
    this.goalStep = null
    this.pendingControl = null
    this.currentPromptIsNativeSlash = false
    this.currentPromptIsCompactSlash = false
    this.preserveStallsNextReview = false
    if (this.goal?.status === 'active' && (state !== 'completed' || error !== null)) {
      this.goal = {
        ...this.goal,
        status: 'paused',
        reason: state === 'interrupted' ? '用户已停止执行' : (error ?? '回合执行中断')
      }
    }
    this.clearGoalActivity()
  }

  protected override onTurnPromptSettled(
    _frame: { result?: unknown },
    outcome: { state: ChatTurnState; error: string | null },
    at: number
  ): boolean {
    if (this.pendingControl) {
      const control = this.pendingControl
      this.pendingControl = null
      if (control.reply) this.appendAssistantText(control.reply, at)
      this.finishOpenTurn(control.state, control.error, at)
      return true
    }

    const wasNativeSlash = this.currentPromptIsNativeSlash
    const wasCompactSlash = this.currentPromptIsCompactSlash
    this.currentPromptIsNativeSlash = false
    this.currentPromptIsCompactSlash = false

    if (!this.goal) {
      this.preserveStallsNextReview = false
      this.clearGoalActivity()
      return false
    }

    if (outcome.state !== 'completed') {
      this.preserveStallsNextReview = false
      if (this.goal.status === 'active') {
        this.goal = {
          ...this.goal,
          status: 'paused',
          reason: outcome.state === 'interrupted' ? '用户已停止执行' : (outcome.error ?? '回合执行失败')
        }
      }
      this.clearGoalActivity()
      return false
    }

    if (this.goal.status !== 'active') {
      this.preserveStallsNextReview = false
      this.clearGoalActivity()
      return false
    }

    // OpenCode ACP admits non-/compact custom slash commands via session.command and may return end_turn
    // while the command's model turn is still queued or running; pause cleanly instead of judging prematurely.
    if (wasNativeSlash && !wasCompactSlash) {
      this.preserveStallsNextReview = false
      const reason = '已提交斜杠命令，等待命令执行完毕'
      this.goal = { ...this.goal, status: 'paused', reason }
      this.clearGoalActivity()
      this.items.notice('info', '已提交斜杠命令，目标已暂停以避免在命令执行完成前提前裁决；待命令完成后可发送 /goal resume 继续', at)
      return false
    }

    // Count each completed main-session goal execution segment (excluding housekeeping commands like /compact).
    if (!wasNativeSlash) {
      this.goal = { ...this.goal, rounds: this.goal.rounds + 1 }
    }

    // Yield at the current round boundary when a replacing or stopping /goal command (start/pause/clear)
    // is waiting in ChatQueue so ChatHost.pump() dispatches queued items instead of running more rounds of the old goal.
    const queuedGoal = this.inspectQueuedGoalCommands()
    if (queuedGoal.hasReplacingOrStopping) {
      this.preserveStallsNextReview = false
      if (queuedGoal.firstIsReplacingOrStopping) {
        this.goal = { ...this.goal, status: 'paused', reason: QUEUED_GOAL_PAUSE_REASON }
      }
      this.clearGoalActivity()
      return false
    }
    if (queuedGoal.hasQueuedNativeSlash) {
      // Yield at the turn boundary while keeping the goal active so ChatHost.pump() dispatches
      // queued slash commands (/compact, /init, custom commands) via session/prompt before resuming review.
      this.clearGoalActivity()
      return false
    }

    if (!this.supportsSessionDelete || this.isForkDeleteUnrecoverableOrUnretried || this.timedOutReviewCreates.size > 0) {
      this.preserveStallsNextReview = false
      const reason = (!this.supportsSessionDelete || this.forkDeleteUnsupported)
        ? '当前 OpenCode 环境不支持清理审查分支会话'
        : this.failedDeleteForkIds.size > 0
          ? '上一审查分支清理尚未完成，等待清理后恢复自动审查'
          : '上一审查分支创建尚未响应，等待清理后恢复自动审查'
      this.goal = { ...this.goal, status: 'paused', reason }
      this.clearGoalActivity()
      this.items.notice('info', `${reason}，已完成本轮执行并暂停目标；可发送 /goal resume 继续下一轮`, at)
      return false
    }

    this.goalStep = { phase: 'fork', requestId: this.nextInternalId('fork'), attempt: 1 }
    this.setStageActivity(GOAL_CHECKING)
    return true
  }

  protected override onInternalResponse(
    frame: { id?: string | number; result?: unknown; error?: { code: number; message: string } },
    _request: { method: string; params: unknown },
    at: number
  ): void {
    const id = frame.id !== undefined ? String(frame.id) : ''

    if (id.startsWith(`${INTERNAL_PREFIX}delete-`)) {
      const entry = this.cleanupForks.get(id)
      this.cleanupForks.delete(id)
      const timedOutForkId = this.timedOutDeletes.get(id)
      this.timedOutDeletes.delete(id)
      const forkSessionId = entry?.forkSessionId ?? timedOutForkId
      if (!forkSessionId) return
      if (!frame.error || isMissingSessionError(frame.error)) {
        this.activeCreatedForkIds.delete(forkSessionId)
        this.failedDeleteForkIds.delete(forkSessionId)
        this.deferredStartupCleanups.delete(forkSessionId)
        for (const [otherReqId, otherEntry] of [...this.cleanupForks.entries()]) {
          if (otherEntry.forkSessionId === forkSessionId) {
            this.cleanupForks.delete(otherReqId)
            this.dropInternalRequest(otherReqId)
          }
        }
        for (const [timedReqId, timedFid] of [...this.timedOutDeletes.entries()]) {
          if (timedFid === forkSessionId) {
            this.timedOutDeletes.delete(timedReqId)
            this.dropInternalRequest(timedReqId)
          }
        }
        if (this.goal?.pendingCleanupSessionIds) {
          const remaining = this.goal.pendingCleanupSessionIds.filter((fid) => fid !== forkSessionId)
          const { pendingCleanupSessionIds: _old, ...restGoal } = this.goal
          this.goal = remaining.length > 0 ? { ...restGoal, pendingCleanupSessionIds: remaining } : restGoal
        }
        this.markAbandonedJudgeCleanupSettled(forkSessionId, at)
        this.releaseForkCostIfIdle(forkSessionId)
        return
      }
      if (!entry) return
      if (frame.error.code !== JSONRPC_METHOD_NOT_FOUND && entry.attempts < 2) {
        this.enqueueForkDelete(entry.forkSessionId, entry.attempts + 1, at)
        return
      }
      if (frame.error.code === JSONRPC_METHOD_NOT_FOUND) {
        this.forkDeleteUnsupported = true
      } else {
        this.markFailedDeleteForkId(entry.forkSessionId)
      }
      // Retain forkSessionId in activeCreatedForkIds so sessionState() retries deletion on a later reopened process.
      this.releaseAbandonedJudgesForFork(entry.forkSessionId)
      this.releaseForkCostIfIdle(entry.forkSessionId)
      this.items.notice('warning', `未能清理审查分支会话（${entry.forkSessionId}）：${frame.error.message}，后续将暂停分支自动审查`, at)
      if (this.goalStep?.phase === 'fork' && !this.hasRequestInFlight(this.goalStep.requestId) && this.hasOpenTurn()) {
        this.pauseAndFinishGoal('warning', '目标已暂停：上一审查分支清理失败，已停止创建新审查会话；可发送 /goal resume 继续', at)
      }
      return
    }

    const abandoned = this.abandonedJudges.get(id)
    if (abandoned) {
      this.abandonedJudges.delete(id)
      this.attributeTurnUsage(abandoned.turnRef, frame.result, null, at)
      this.unpinSettledTurn(abandoned.turnRef)
      this.releaseForkCostIfIdle(abandoned.forkSessionId)
      return
    }

    const step = this.goalStep
    if (id.startsWith(`${INTERNAL_PREFIX}fork-`)) {
      this.pendingReviewCreates.delete(id)
      const timedOut = this.timedOutReviewCreates.delete(id) || this.retiredTimedOutReviewCreates.delete(id)
      this.consecutiveUnansweredReviewCreates = 0
      // Extract sessionId independently of configOptions so malformed or late timed-out fork payloads are still deleted.
      const forkSessionId = !frame.error ? ForkSessionIdOnly.safeParse(frame.result ?? {}).data?.sessionId : undefined
      if (forkSessionId) {
        this.trackCreatedForkId(forkSessionId)
      }
      if (timedOut || !step || step.phase !== 'fork' || step.requestId !== id || !this.hasOpenTurn() || this.isStoppingTurn || !this.goal || this.goal.status !== 'active') {
        if (forkSessionId) this.enqueueForkDelete(forkSessionId, 1, at)
        if (!timedOut && step?.phase === 'fork' && step.requestId === id) {
          this.goalStep = null
          this.clearGoalActivity()
          if (this.hasOpenTurn()) {
            this.finishOpenTurn(this.isStoppingTurn ? 'interrupted' : 'completed', null, at)
          }
        }
        return
      }
      if (!forkSessionId) {
        this.pauseAndFinishGoal('warning', `目标已暂停：无法创建审查分支（${frame.error?.message ?? '未返回会话 ID'}），可发送 /goal resume 继续`, at)
        return
      }

      const parsedConfigs = ForkConfigsOnly.safeParse(frame.result ?? {})
      const configs = parsedConfigs.success ? parsedConfigs.data.configOptions : []
      // Require Antumi's dedicated no-tools goal reviewer agent so neither built-in nor MCP tools can execute in review forks.
      const forkMode = configs.find((entry) => entry.category === 'mode')
      const supportsGoalReview = Boolean(
        forkMode &&
        (forkMode.currentValue === OPENCODE_GOAL_REVIEW_AGENT || valuesOf(forkMode).some((opt) => opt.value === OPENCODE_GOAL_REVIEW_AGENT))
      )
      if (!forkMode || !supportsGoalReview) {
        this.enqueueForkDelete(forkSessionId, 1, at)
        this.pauseAndFinishGoal('warning', '目标已暂停：无法将审查分支切换为无工具只读审查模式，可发送 /goal resume 继续', at)
        return
      }

      // Read confirmed UI model first, falling back to OpenCode's reported raw default model when no user override is pending.
      const wantedModel = this.currentOption('model') ?? this.mainRawConfigValue('model')
      const forkModel = configs.find((entry) => entry.category === 'model')
      if (!wantedModel || !forkModel) {
        this.enqueueForkDelete(forkSessionId, 1, at)
        this.pauseAndFinishGoal('warning', '目标已暂停：无法确认主会话目标模型，可发送 /goal resume 继续', at)
        return
      }
      if (!this.isModelAllowedByProvider(wantedModel)) {
        this.enqueueForkDelete(forkSessionId, 1, at)
        this.pauseAndFinishGoal('warning', '目标已暂停：当前会话模型不在所选服务商允许列表中，可发送 /goal resume 继续', at)
        return
      }
      if (forkModel.currentValue !== wantedModel && !valuesOf(forkModel).some((opt) => opt.value === wantedModel)) {
        this.enqueueForkDelete(forkSessionId, 1, at)
        this.pauseAndFinishGoal('warning', '目标已暂停：审查分支不支持当前所选模型，可发送 /goal resume 继续', at)
        return
      }

      this.registerForkCostTracker(forkSessionId)

      const wantedEffort = this.currentOption('effort') ?? this.mainRawConfigValue('thought_level')
      const forkThought = configs.find((entry) => entry.category === 'thought_level')
      const pendingConfigs: Array<{ requestId: string; configId: string; category: 'mode' | 'model' | 'thought_level'; value: string; sentAt: number | null }> = []
      let effortEvaluated = true
      if (forkModel.currentValue !== wantedModel) {
        pendingConfigs.push({ requestId: this.nextInternalId('cfg'), configId: forkModel.id, category: 'model', value: wantedModel, sentAt: null })
        effortEvaluated = wantedEffort === null
      } else if (wantedEffort !== null) {
        if (forkThought?.currentValue !== wantedEffort) {
          const catalogThought = this.modelThoughtLevel(wantedModel)
          const thoughtConfigId = forkThought?.id ?? catalogThought?.id
          const allowedEfforts = forkThought ? valuesOf(forkThought) : (catalogThought?.values ?? [])
          if (!thoughtConfigId || !allowedEfforts.some((opt) => opt.value === wantedEffort)) {
            this.enqueueForkDelete(forkSessionId, 1, at)
            this.pauseAndFinishGoal('warning', '目标已暂停：审查分支不支持当前所选推理档位，可发送 /goal resume 继续', at)
            return
          }
          pendingConfigs.push({ requestId: this.nextInternalId('cfg'), configId: thoughtConfigId, category: 'thought_level', value: wantedEffort, sentAt: null })
        }
      }
      if (forkMode.currentValue !== OPENCODE_GOAL_REVIEW_AGENT) {
        pendingConfigs.push({ requestId: this.nextInternalId('cfg'), configId: forkMode.id, category: 'mode', value: OPENCODE_GOAL_REVIEW_AGENT, sentAt: null })
      }

      if (pendingConfigs.length > 0) {
        this.goalStep = {
          phase: 'configure-fork',
          forkSessionId,
          attempt: step.attempt,
          requiredMode: OPENCODE_GOAL_REVIEW_AGENT,
          requiredModel: wantedModel,
          requiredEffort: wantedEffort,
          initialMode: forkMode.currentValue,
          initialModel: forkModel.currentValue,
          initialEffort: forkThought?.currentValue ?? null,
          effortEvaluated,
          pendingConfigs
        }
      } else {
        this.goalStep = {
          phase: 'judge',
          requestId: this.nextInternalId('judge'),
          forkSessionId,
          attempt: step.attempt,
          requiredMode: OPENCODE_GOAL_REVIEW_AGENT,
          requiredModel: wantedModel,
          requiredEffort: wantedEffort,
          text: '',
          sentAt: null,
          lastActivityAt: null
        }
      }
      return
    }

    if (!step || !this.hasOpenTurn()) return

    if (step.phase === 'configure-fork' && step.pendingConfigs[0]?.requestId === id) {
      const expected = step.pendingConfigs.shift()!
      if (!this.goal || this.goal.status !== 'active' || this.isStoppingTurn) {
        this.dropPendingConfigRequests(step)
        this.enqueueForkDelete(step.forkSessionId, 1, at)
        this.goalStep = null
        this.clearGoalActivity()
        this.finishOpenTurn(this.isStoppingTurn ? 'interrupted' : 'completed', null, at)
        return
      }
      const returnedConfigs = !frame.error ? ConfigResponse.safeParse(frame.result).data?.configOptions : undefined
      const returnedMatch = returnedConfigs?.find((entry) => entry.id === expected.configId)
      const stepConfirmed = Boolean(returnedMatch && returnedMatch.currentValue === expected.value)
      const modeOpt = returnedConfigs?.find((entry) => entry.category === 'mode')
      const modelOpt = returnedConfigs?.find((entry) => entry.category === 'model')
      const returnedThought = returnedConfigs?.find((entry) => entry.category === 'thought_level')
      const modeStillPending = step.pendingConfigs.some((cfg) => cfg.category === 'mode')
      const modeValid = Boolean(
        modeOpt &&
        (modeOpt.currentValue === step.requiredMode || (modeStillPending && modeOpt.currentValue === step.initialMode))
      )
      // pendingConfigs queues model before thought_level and mode (FIFO), so once any response arrives model must already equal requiredModel.
      const modelValid = Boolean(
        modelOpt &&
        modelOpt.currentValue === step.requiredModel &&
        this.isModelAllowedByProvider(modelOpt.currentValue)
      )
      if (!frame.error && stepConfirmed && modeValid && modelValid && expected.category === 'model' && step.requiredEffort !== null && !step.effortEvaluated) {
        step.effortEvaluated = true
        step.initialEffort = returnedThought?.currentValue ?? null
        if (returnedThought?.currentValue !== step.requiredEffort) {
          const catalogThought = this.modelThoughtLevel(step.requiredModel)
          const thoughtConfigId = returnedThought?.id ?? catalogThought?.id
          const allowedEfforts = returnedThought ? valuesOf(returnedThought) : (catalogThought?.values ?? [])
          if (!thoughtConfigId || !allowedEfforts.some((opt) => opt.value === step.requiredEffort)) {
            this.dropPendingConfigRequests(step)
            this.enqueueForkDelete(step.forkSessionId, 1, at)
            this.pauseAndFinishGoal('warning', '目标已暂停：审查分支不支持当前所选推理档位，可发送 /goal resume 继续', at)
            return
          }
          step.pendingConfigs.unshift({
            requestId: this.nextInternalId('cfg'),
            configId: thoughtConfigId,
            category: 'thought_level',
            value: step.requiredEffort,
            sentAt: null
          })
        }
      }
      const thoughtStillPending = !step.effortEvaluated || step.pendingConfigs.some((cfg) => cfg.category === 'thought_level')
      const thoughtValid = step.requiredEffort === null || (
        thoughtStillPending
          ? (!returnedThought || returnedThought.currentValue === step.requiredEffort || returnedThought.currentValue === step.initialEffort)
          : Boolean(returnedThought && returnedThought.currentValue === step.requiredEffort)
      )
      if (frame.error || !stepConfirmed || !modeValid || !modelValid || !thoughtValid) {
        this.dropPendingConfigRequests(step)
        this.enqueueForkDelete(step.forkSessionId, 1, at)
        this.pauseAndFinishGoal('warning', `目标已暂停：无法配置审查分支（${frame.error?.message ?? '配置未生效'}），可发送 /goal resume 继续`, at)
        return
      }
      if (step.pendingConfigs.length === 0) {
        this.goalStep = {
          phase: 'judge',
          requestId: this.nextInternalId('judge'),
          forkSessionId: step.forkSessionId,
          attempt: step.attempt,
          requiredMode: step.requiredMode,
          requiredModel: step.requiredModel,
          requiredEffort: step.requiredEffort,
          text: '',
          sentAt: null,
          lastActivityAt: null
        }
      }
      return
    }

    if (step.phase === 'judge' && step.requestId === id) {
      this.enqueueForkDelete(step.forkSessionId, 1, at)
      this.recordSegmentTokens(frame.result)

      const stop = PromptResponseShape.safeParse(frame.result).data?.stopReason
      if (stop === 'cancelled' || this.isStoppingTurn) {
        this.preserveStallsNextReview = false
        if (this.goal?.status === 'active') {
          this.goal = { ...this.goal, status: 'paused', reason: '用户已停止执行' }
        }
        this.goalStep = null
        this.clearGoalActivity()
        this.finishOpenTurn('interrupted', null, at)
        return
      }

      if (!this.goal || this.goal.status !== 'active') {
        this.preserveStallsNextReview = false
        this.goalStep = null
        this.clearGoalActivity()
        this.finishOpenTurn('completed', null, at)
        return
      }

      if (frame.error) {
        this.preserveStallsNextReview = false
        if (isContextOverflowError(frame.error.message)) {
          this.pauseAndFinishGoal('warning', '目标审查超出当前模型的上下文窗口，目标已暂停；可切换到更大上下文窗口的模型后发送 /goal resume 继续', at)
        } else {
          this.pauseAndFinishGoal('warning', `目标审查失败，目标已暂停：${frame.error.message}`, at)
        }
        return
      }

      if (stop !== 'end_turn') {
        if (step.attempt === 1 && this.supportsSessionDelete && !this.isForkDeleteUnrecoverableOrUnretried && this.timedOutReviewCreates.size === 0) {
          this.goalStep = { phase: 'fork', requestId: this.nextInternalId('fork'), attempt: 2 }
          return
        }
        this.preserveStallsNextReview = false
        this.pauseAndFinishGoal('warning', `目标已暂停：目标完成检查未正常结束（${stop ?? '未返回结束原因'}），可发送 /goal resume 继续`, at)
        return
      }

      const verdict = parseGoalVerdict(step.text)
      if (!verdict) {
        if (step.attempt === 1 && this.supportsSessionDelete && !this.isForkDeleteUnrecoverableOrUnretried && this.timedOutReviewCreates.size === 0) {
          this.goalStep = { phase: 'fork', requestId: this.nextInternalId('fork'), attempt: 2 }
          return
        }
        this.preserveStallsNextReview = false
        this.pauseAndFinishGoal('warning', '目标已暂停：未能解析目标完成检查结果，可发送 /goal resume 继续', at)
        return
      }

      if (verdict.verdict === 'done') {
        this.preserveStallsNextReview = false
        this.goal = { ...this.goal, status: 'complete', reason: verdict.reason, lastJudgeReason: verdict.reason }
        this.goalStep = null
        this.clearGoalActivity()
        this.items.notice('info', `目标已达成：${verdict.reason}`, at)
        this.finishOpenTurn('completed', null, at)
        return
      }

      if (verdict.verdict === 'blocked' || verdict.verdict === 'paused') {
        this.preserveStallsNextReview = false
        this.goal = { ...this.goal, status: 'paused', reason: verdict.reason, lastJudgeReason: verdict.reason }
        this.goalStep = null
        this.clearGoalActivity()
        this.items.notice('info', `目标已暂停：${verdict.reason}`, at)
        this.finishOpenTurn('completed', null, at)
        return
      }

      const preserveStalls = this.preserveStallsNextReview
      this.preserveStallsNextReview = false
      const stalled = sameGoalReason(this.goal.lastJudgeReason, verdict.reason) || !this.roundUsedTools
      const stalls = preserveStalls ? this.goal.stalls : (stalled ? this.goal.stalls + 1 : 0)
      if (stalls >= MAX_GOAL_STALLS) {
        this.goal = { ...this.goal, status: 'paused', stalls, reason: `连续未取得进展：${verdict.reason}`, lastJudgeReason: verdict.reason }
        this.goalStep = null
        this.clearGoalActivity()
        this.items.notice('warning', `目标已暂停（连续 ${stalls} 轮未取得实质进展）：${verdict.reason}`, at)
        this.finishOpenTurn('completed', null, at)
        return
      }

      if (this.goal.rounds >= this.goal.maxRounds) {
        this.goal = { ...this.goal, status: 'paused', stalls, reason: `已达到最大轮数上限（${this.goal.maxRounds} 轮）`, lastJudgeReason: verdict.reason }
        this.goalStep = null
        this.clearGoalActivity()
        this.items.notice('warning', `目标已暂停：已达到最大轮数上限（${this.goal.maxRounds} 轮），可发送 /goal resume 继续执行`, at)
        this.finishOpenTurn('completed', null, at)
        return
      }

      this.goal = { ...this.goal, stalls, reason: verdict.reason, lastJudgeReason: verdict.reason }
      this.roundUsedTools = false
      const promptText = buildGoalContinuationPrompt(this.goal.objective, [
        verdict.reason,
        verdict.nextStep ? `Next step: ${verdict.nextStep}` : undefined
      ])
      this.goalStep = { phase: 'continue', requestId: this.nextInternalId('continue'), prompt: [{ type: 'text', text: promptText }] }
      this.setStageActivity(`正在执行目标（第 ${this.goal.rounds + 1}/${this.goal.maxRounds} 轮）`)
    }
  }

  private registerForkCostTracker(forkSessionId: string): void {
    const turnRef = this.activeTurnRef()
    this.pinSettledTurn(turnRef)
    while (this.forkCosts.size >= MAX_PENDING_CLEANUPS) {
      const oldest = this.forkCosts.keys().next().value
      if (!oldest) break
      const evicted = this.forkCosts.get(oldest)
      this.forkCosts.delete(oldest)
      this.unpinSettledTurn(evicted?.turnRef ?? null)
    }
    this.forkCosts.set(forkSessionId, { turnRef, accountedUsd: 0 })
  }

  private releaseForkCostIfIdle(forkSessionId: string): void {
    const tracked = this.forkCosts.get(forkSessionId)
    if (!tracked) return
    for (const entry of this.cleanupForks.values()) {
      if (entry.forkSessionId === forkSessionId) return
    }
    for (const entry of this.abandonedJudges.values()) {
      if (entry.forkSessionId === forkSessionId) return
    }
    this.forkCosts.delete(forkSessionId)
    this.unpinSettledTurn(tracked.turnRef)
  }

  private abandonActiveJudge(step: Extract<GoalStep, { phase: 'judge' }>, sendCancelFrame: boolean, at: number): void {
    const turnRef = this.activeTurnRef()
    this.pinSettledTurn(turnRef)
    // Eviction omits session/cancel intentionally because enqueueForkDelete below already terminates the fork session on OpenCode.
    while (this.abandonedJudges.size >= MAX_PENDING_CLEANUPS) {
      const oldestKey = this.abandonedJudges.keys().next().value
      if (!oldestKey) break
      const evicted = this.abandonedJudges.get(oldestKey)
      this.abandonedJudges.delete(oldestKey)
      this.unpinSettledTurn(evicted?.turnRef ?? null)
      this.dropInternalRequest(oldestKey)
    }
    this.abandonedJudges.set(step.requestId, {
      forkSessionId: step.forkSessionId,
      turnRef,
      cleanupSettledAt: null
    })
    if (sendCancelFrame) {
      this.queueWireFrame(`cancel:${step.forkSessionId}`, {
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: step.forkSessionId }
      })
    }
    // Schedule session/delete immediately so fork cleanup and main turn settlement never hang if the cancelled judge prompt never replies.
    this.enqueueForkDelete(step.forkSessionId, 1, at)
  }

  private dropPendingConfigRequests(step: GoalStep | null): void {
    if (step?.phase !== 'configure-fork') return
    for (const cfg of step.pendingConfigs) {
      this.dropInternalRequest(cfg.requestId)
    }
  }

  private settleBetweenRoundControl(at: number): void {
    const step = this.goalStep
    if (!step) return
    if (step.phase === 'judge' && this.hasRequestInFlight(step.requestId)) {
      this.abandonActiveJudge(step, true, at)
    } else if (step.phase === 'configure-fork' || step.phase === 'judge') {
      this.dropPendingConfigRequests(step)
      this.enqueueForkDelete(step.forkSessionId, 1, at)
    }
    this.goalStep = null
    this.finishOpenTurn('completed', null, at)
  }

  private retireActiveReviewFork(at: number): void {
    const step = this.goalStep
    if (!step) return
    if (step.phase === 'judge' && this.hasRequestInFlight(step.requestId)) {
      this.abandonActiveJudge(step, true, at)
    } else if (step.phase === 'configure-fork' || step.phase === 'judge') {
      this.dropPendingConfigRequests(step)
      this.enqueueForkDelete(step.forkSessionId, 1, at)
    }
    this.goalStep = null
  }

  private inspectQueuedGoalCommands(): { hasReplacingOrStopping: boolean; firstIsReplacingOrStopping: boolean; hasQueuedNativeSlash: boolean } {
    const activeEntries = this.queuedMessages().filter((entry) => !entry.held)
    if (activeEntries.length === 0) return { hasReplacingOrStopping: false, firstIsReplacingOrStopping: false, hasQueuedNativeSlash: false }
    const isReplacingOrStopping = (entry: (typeof activeEntries)[number]): boolean => {
      const cmd = parseOpenCodeGoalCommand(entry.text, this.isLiteralSlash(entry.text, entry.references, entry.literalSlashPrompt))
      return Boolean(cmd && (cmd.kind === 'start' || cmd.kind === 'clear' || cmd.kind === 'pause'))
    }
    const firstIsReplacingOrStopping = isReplacingOrStopping(activeEntries[0]!)
    const hasReplacingOrStopping = firstIsReplacingOrStopping || activeEntries.slice(1).some((entry) => isReplacingOrStopping(entry))
    const hasQueuedNativeSlash = activeEntries.some((entry) =>
      isNativeOpenCodeSlashCommand(entry.text, this.isLiteralSlash(entry.text, entry.references, entry.literalSlashPrompt))
    )
    return { hasReplacingOrStopping, firstIsReplacingOrStopping, hasQueuedNativeSlash }
  }

  private recordLiveToolSupplemental(toolCallId: string, rawOutput: unknown): void {
    const itemKey = `tool:${toolCallId}`
    const prev = this.liveToolSupplemental.get(itemKey)
    if (rawOutput === undefined) return
    const rawMeta = z.looseObject({
      exitCode: z.number().int().nullish(),
      error: z.string().optional(),
      output: z.string().optional(),
      metadata: z.looseObject({
        exitCode: z.number().int().nullish(),
        output: z.string().optional()
      }).optional()
    }).safeParse(rawOutput).data
    const primaryOut = typeof rawOutput === 'string'
      ? rawOutput.trim()
      : (rawMeta?.output?.trim() || rawMeta?.metadata?.output?.trim() || rawMeta?.error?.trim() || '')
    const extraRaw = this.extractExtraRawOutputFields(rawOutput)
    const rawText = primaryOut ? clipMiddle(primaryOut, 8_000) : prev?.rawText
    const extraMeta = this.mergeExtraMetaStrings(prev?.extraMeta, extraRaw)
    if (!rawText && !extraMeta) return
    if (!this.liveToolSupplemental.has(itemKey)) {
      while (this.liveToolSupplemental.size >= MAX_LIVE_TOOL_SUPPLEMENTAL) {
        const oldest = this.liveToolSupplemental.keys().next().value
        if (!oldest) break
        this.liveToolSupplemental.delete(oldest)
      }
    }
    this.liveToolSupplemental.set(itemKey, {
      ...(rawText ? { rawText } : {}),
      ...(extraMeta ? { extraMeta } : {})
    })
  }

  private nextInternalId(kind: string): string {
    return `${INTERNAL_PREFIX}${kind}-${++this.goalSeq}`
  }

  private activeMainModel(): string | null {
    return this.currentOption('model') ?? this.mainRawConfigValue('model')
  }

  private hasDisallowedProviderModel(): boolean {
    if (!this.stageOptions.providerModels) return false
    const activeModel = this.activeMainModel()
    return !activeModel || !this.isModelAllowedByProvider(activeModel)
  }

  private mergeExtraMetaStrings(previous: string | undefined, next: string): string | undefined {
    if (!next) return previous
    if (!previous) return clipMiddle(next, 4_000)
    try {
      const prevParsed: unknown = JSON.parse(previous)
      const nextParsed: unknown = JSON.parse(next)
      if (
        prevParsed &&
        nextParsed &&
        typeof prevParsed === 'object' &&
        typeof nextParsed === 'object' &&
        !Array.isArray(prevParsed) &&
        !Array.isArray(nextParsed)
      ) {
        const merged: Record<string, unknown> = { ...prevParsed, ...nextParsed }
        const prevMeta = Reflect.get(prevParsed, 'metadata')
        const nextMeta = Reflect.get(nextParsed, 'metadata')
        if (
          prevMeta &&
          nextMeta &&
          typeof prevMeta === 'object' &&
          typeof nextMeta === 'object' &&
          !Array.isArray(prevMeta) &&
          !Array.isArray(nextMeta)
        ) {
          merged.metadata = { ...prevMeta, ...nextMeta }
        }
        return clipMiddle(JSON.stringify(merged), 4_000)
      }
    } catch { /* Fall back to latest clipped string when previous was middle-clipped. */ }
    return clipMiddle(next, 4_000)
  }

  private isModelAllowedByProvider(modelId: string): boolean {
    return !this.stageOptions.providerModels || this.stageOptions.providerModels.some((entry) => entry.id === modelId)
  }

  private pushReplayChunk(chunk: { role: 'User' | 'Assistant' | 'Tool'; key?: string; text: string; tool?: ReplayToolState }): void {
    while (this.replayedChunks.length >= MAX_REPLAY_EVIDENCE_ITEMS) {
      this.replayedChunks.shift()
    }
    this.replayedChunks.push(chunk)
  }

  private formatSessionReplayEvidence(): string | undefined {
    if (this.replayedChunks.length === 0) return undefined
    const entries = this.replayedChunks
      .map((chunk) => chunk.role === 'Tool' ? chunk.text.trim() : `[${chunk.role}]\n${chunk.text.trim()}`)
      .filter(Boolean)
    return entries.length > 0 ? boundEvidenceEntries(entries, 40_000) : undefined
  }

  private sessionReplayEvidence(): string | undefined {
    return this.formatSessionReplayEvidence() ?? this.persistedReplayEvidence
  }

  private markFailedDeleteForkId(forkSessionId: string): void {
    if (!forkSessionId || this.failedDeleteForkIds.has(forkSessionId)) return
    while (this.failedDeleteForkIds.size >= MAX_PENDING_CLEANUPS) {
      const oldest = this.failedDeleteForkIds.values().next().value
      if (!oldest) break
      this.failedDeleteForkIds.delete(oldest)
    }
    this.failedDeleteForkIds.add(forkSessionId)
  }

  private retryTransientFailedDeletes(at: number): void {
    if (!this.supportsSessionDelete || this.forkDeleteUnsupported || this.failedDeleteForkIds.size === 0) return
    for (const forkId of [...this.failedDeleteForkIds]) {
      this.enqueueForkDelete(forkId, 1, at)
    }
  }

  private trackCreatedForkId(forkSessionId: string): void {
    if (!forkSessionId || this.activeCreatedForkIds.has(forkSessionId)) return
    while (this.activeCreatedForkIds.size >= MAX_PENDING_CLEANUPS) {
      const oldest = this.activeCreatedForkIds.values().next().value
      if (!oldest) break
      this.activeCreatedForkIds.delete(oldest)
    }
    this.activeCreatedForkIds.add(forkSessionId)
  }

  private rememberTimedOutDelete(requestId: string, forkSessionId: string): void {
    while (this.timedOutDeletes.size >= MAX_PENDING_CLEANUPS) {
      const oldest = this.timedOutDeletes.keys().next().value
      if (!oldest) break
      this.timedOutDeletes.delete(oldest)
      this.dropInternalRequest(oldest)
    }
    this.timedOutDeletes.set(requestId, forkSessionId)
  }

  private rememberTimedOutReviewCreate(requestId: string): void {
    while (this.timedOutReviewCreates.size >= MAX_PENDING_CLEANUPS) {
      const oldest = this.timedOutReviewCreates.values().next().value
      if (!oldest) break
      this.timedOutReviewCreates.delete(oldest)
      this.dropInternalRequest(oldest)
    }
    this.timedOutReviewCreates.add(requestId)
  }

  private retireTimedOutReviewCreates(): void {
    for (const requestId of this.timedOutReviewCreates) {
      while (this.retiredTimedOutReviewCreates.size >= MAX_PENDING_CLEANUPS) {
        const oldest = this.retiredTimedOutReviewCreates.values().next().value
        if (!oldest) break
        this.retiredTimedOutReviewCreates.delete(oldest)
        this.dropInternalRequest(oldest)
      }
      this.retiredTimedOutReviewCreates.add(requestId)
    }
    this.timedOutReviewCreates.clear()
  }

  private markAbandonedJudgeCleanupSettled(forkSessionId: string, at: number): void {
    for (const entry of this.abandonedJudges.values()) {
      if (entry.forkSessionId === forkSessionId && entry.cleanupSettledAt === null) {
        entry.cleanupSettledAt = at
      }
    }
  }

  private releaseAbandonedJudgesForFork(forkSessionId: string): void {
    for (const [requestId, entry] of [...this.abandonedJudges.entries()]) {
      if (entry.forkSessionId === forkSessionId) {
        this.abandonedJudges.delete(requestId)
        this.unpinSettledTurn(entry.turnRef)
        this.dropInternalRequest(requestId)
      }
    }
  }

  private collectUnfinishedForkSessionIds(): string[] {
    const seen = new Set<string>()
    const add = (id: string | undefined) => {
      if (id && seen.size < MAX_PENDING_CLEANUPS) seen.add(id)
    }
    for (const id of this.activeCreatedForkIds) add(id)
    for (const id of this.deferredStartupCleanups) add(id)
    if (this.goalStep?.phase === 'configure-fork' || this.goalStep?.phase === 'judge') {
      add(this.goalStep.forkSessionId)
    }
    for (const entry of this.cleanupForks.values()) add(entry.forkSessionId)
    for (const id of this.goal?.pendingCleanupSessionIds ?? []) add(id)
    return [...seen]
  }

  private mergeReplayWithPriorEvidence(prior: string | undefined, replay: string | undefined): string | undefined {
    if (!replay) return prior
    if (!prior) return replay
    const missingReplayBlocks = replay
      .split('\n\n')
      .map((block) => block.trim())
      .filter((block) => Boolean(block) && !prior.includes(block))
    if (missingReplayBlocks.length === 0) return prior
    return boundEvidenceEntries([...missingReplayBlocks, prior], 40_000)
  }

  private extractExtraRawOutputFields(rawOutput: unknown): string {
    if (typeof rawOutput !== 'object' || rawOutput === null || Array.isArray(rawOutput)) return ''
    const extra: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(rawOutput)) {
      if (key === 'exitCode' || key === 'output' || key === 'error') continue
      if (key === 'metadata' && typeof val === 'object' && val !== null && !Array.isArray(val)) {
        const packedExtra = Reflect.get(val, '_antumiExtra')
        if (typeof packedExtra === 'string' && packedExtra) return packedExtra
        const extraMeta: Record<string, unknown> = {}
        for (const [mk, mv] of Object.entries(val)) {
          if (mk === 'exitCode' || mk === 'output' || mk === '_antumiExtra') continue
          extraMeta[mk] = mv
        }
        if (Object.keys(extraMeta).length > 0) extra.metadata = extraMeta
        continue
      }
      extra[key] = val
    }
    return Object.keys(extra).length > 0 ? JSON.stringify(extra) : ''
  }

  private clipRawOutputValue(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') return clipMiddle(value, 6_000)
    if (typeof value !== 'object' || value === null) return value
    if (depth >= 4) return clipMiddle(JSON.stringify(value) ?? '', 4_000)
    if (Array.isArray(value)) {
      return value.slice(0, 50).map((item) => this.clipRawOutputValue(item, depth + 1))
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value).slice(0, 50)) {
      out[k] = this.clipRawOutputValue(v, depth + 1)
    }
    return out
  }

  private compactReplayUpdateForLog(rawUpdate: Record<string, unknown>): Record<string, unknown> {
    const su = typeof rawUpdate.sessionUpdate === 'string' ? rawUpdate.sessionUpdate : ''
    if (su === 'user_message_chunk' || su === 'agent_message_chunk') {
      const text = z.looseObject({ text: z.string().optional() }).safeParse(rawUpdate.content).data?.text ?? ''
      return {
        sessionUpdate: su,
        ...(text ? { content: { type: 'text', text: clipMiddle(text, 12_000) } } : {})
      }
    }
    const entries = z.array(z.looseObject({
      type: z.string(),
      content: z.unknown().optional(),
      path: z.string().optional(),
      oldText: z.string().nullish(),
      newText: z.string().optional()
    })).safeParse(rawUpdate.content).data
    const compactContent = entries?.flatMap((entry): Record<string, unknown>[] => {
      if (entry.type === 'content') {
        const text = z.looseObject({ text: z.string().optional() }).safeParse(entry.content).data?.text
        return text ? [{ type: 'content', content: { type: 'text', text: clipMiddle(text, 12_000) } }] : []
      }
      if (entry.type === 'diff' && entry.path) {
        return [{
          type: 'diff',
          path: entry.path,
          oldText: entry.oldText == null ? null : clipMiddle(entry.oldText, 6_000),
          ...(entry.newText !== undefined ? { newText: clipMiddle(entry.newText, 6_000) } : {})
        }]
      }
      return []
    })
    let compactInput: unknown
    if (rawUpdate.rawInput !== undefined) {
      const serialized = typeof rawUpdate.rawInput === 'string' ? rawUpdate.rawInput : JSON.stringify(rawUpdate.rawInput)
      if (serialized) compactInput = clipMiddle(serialized, 4_000)
    }
    let compactOutput: unknown
    if (rawUpdate.rawOutput !== undefined) {
      const meta = z.looseObject({
        exitCode: z.number().int().nullish(),
        error: z.string().optional(),
        output: z.string().optional(),
        metadata: z.looseObject({ exitCode: z.number().int().nullish(), output: z.string().optional() }).optional()
      }).safeParse(rawUpdate.rawOutput).data
      if (typeof rawUpdate.rawOutput === 'string') {
        compactOutput = clipMiddle(rawUpdate.rawOutput, 12_000)
      } else {
        const clippedObj = this.clipRawOutputValue(rawUpdate.rawOutput)
        const serializedClipped = JSON.stringify(clippedObj)
        if (serializedClipped && serializedClipped !== '{}' && serializedClipped !== '{"metadata":{}}') {
          if (serializedClipped.length <= 12_000) {
            compactOutput = clippedObj
          } else {
            const outStr = meta?.output ?? meta?.metadata?.output ?? meta?.error ?? serializedClipped
            const code = meta?.exitCode ?? meta?.metadata?.exitCode
            const extraRaw = this.extractExtraRawOutputFields(clippedObj)
            compactOutput = {
              ...(code != null ? { exitCode: code } : {}),
              output: clipMiddle(outStr === serializedClipped && extraRaw ? '' : outStr, 8_000),
              ...(extraRaw ? { metadata: { ...(code != null ? { exitCode: code } : {}), _antumiExtra: clipMiddle(extraRaw, 4_000) } } : {})
            }
          }
        }
      }
    }
    return {
      sessionUpdate: su,
      ...(typeof rawUpdate.toolCallId === 'string' ? { toolCallId: rawUpdate.toolCallId } : {}),
      ...(typeof rawUpdate.name === 'string' ? { name: rawUpdate.name } : {}),
      ...(typeof rawUpdate.title === 'string' ? { title: rawUpdate.title } : {}),
      ...(typeof rawUpdate.status === 'string' ? { status: rawUpdate.status } : {}),
      ...(compactInput !== undefined ? { rawInput: compactInput } : {}),
      ...(compactOutput !== undefined ? { rawOutput: compactOutput } : {}),
      ...(compactContent?.length ? { content: compactContent } : {})
    }
  }

  private expireSilentAbandonedJudges(at: number): void {
    for (const [requestId, entry] of [...this.abandonedJudges.entries()]) {
      if (entry.cleanupSettledAt !== null && at - entry.cleanupSettledAt >= DELETE_TIMEOUT_MS) {
        this.abandonedJudges.delete(requestId)
        this.unpinSettledTurn(entry.turnRef)
        this.dropInternalRequest(requestId)
        this.releaseForkCostIfIdle(entry.forkSessionId)
      }
    }
  }

  private expireUnresponsiveInternals(at: number): void {
    this.expireSilentAbandonedJudges(at)

    const stepDue = this.activeReviewStepDeadline()
    if (stepDue !== null && at >= stepDue && this.goalStep) {
      const step = this.goalStep
      if (step.phase === 'configure-fork') {
        this.dropPendingConfigRequests(step)
        this.enqueueForkDelete(step.forkSessionId, 1, at)
        this.goalStep = null
        if (this.hasOpenTurn()) {
          this.pauseAndFinishGoal('warning', '目标已暂停：配置审查分支超时无响应，可发送 /goal resume 继续', at)
        }
      } else if (step.phase === 'judge') {
        this.abandonActiveJudge(step, true, at)
        this.goalStep = null
        if (this.hasOpenTurn()) {
          this.pauseAndFinishGoal('warning', '目标已暂停：目标完成检查超时无响应，可发送 /goal resume 继续', at)
        }
      }
    }

    if (this.cleanupForks.size === 0 && this.pendingReviewCreates.size === 0) return
    let deleteTimedOut = false
    let createTimedOut = false
    let activeForkCreateTimedOut = false
    for (const [requestId, entry] of [...this.cleanupForks.entries()]) {
      const startedAt = entry.sentAt ?? entry.enqueuedAt
      if (startedAt !== null && at - startedAt >= DELETE_TIMEOUT_MS) {
        this.cleanupForks.delete(requestId)
        // Retain forkSessionId in activeCreatedForkIds and keep requestId tracked so late responses or stage reopens still clean up.
        this.markFailedDeleteForkId(entry.forkSessionId)
        this.rememberTimedOutDelete(requestId, entry.forkSessionId)
        this.releaseAbandonedJudgesForFork(entry.forkSessionId)
        this.releaseForkCostIfIdle(entry.forkSessionId)
        deleteTimedOut = true
      }
    }
    for (const [requestId, entry] of [...this.pendingReviewCreates.entries()]) {
      if (entry.sentAt !== null && at - entry.sentAt >= DELETE_TIMEOUT_MS) {
        this.pendingReviewCreates.delete(requestId)
        // Keep requestId in AcpDriver.requests so a late session/new response can still extract sessionId and delete it.
        this.rememberTimedOutReviewCreate(requestId)
        this.consecutiveUnansweredReviewCreates++
        if (
          this.goalStep?.phase === 'fork' &&
          this.goalStep.requestId === requestId &&
          entry.turnRef !== null &&
          entry.turnRef === this.activeTurnRef()
        ) {
          this.goalStep = null
          activeForkCreateTimedOut = true
        }
        createTimedOut = true
      }
    }
    if (!deleteTimedOut && !createTimedOut) return
    this.items.put({
      id: CLEANUP_TIMEOUT_NOTICE_ID,
      kind: 'notice',
      level: 'warning',
      text: CLEANUP_TIMEOUT_NOTICE_TEXT
    }, at)
    if (activeForkCreateTimedOut && this.hasOpenTurn()) {
      this.pauseAndFinishGoal('warning', '目标已暂停：创建审查分支超时无响应，可发送 /goal resume 继续', at)
    } else if (
      this.goalStep?.phase === 'fork' &&
      !this.hasRequestInFlight(this.goalStep.requestId) &&
      this.pendingReviewCreates.size === 0 &&
      this.hasOpenTurn()
    ) {
      const msg = deleteTimedOut
        ? '目标已暂停：上一审查分支清理超时无响应，可发送 /goal resume 继续'
        : '目标已暂停：上一审查分支创建超时无响应，可发送 /goal resume 继续'
      this.pauseAndFinishGoal('warning', msg, at)
    }
  }

  private enqueueForkDelete(forkSessionId: string, attempts = 1, at: number | null = null): void {
    for (const existing of this.cleanupForks.values()) {
      if (existing.forkSessionId === forkSessionId) return
    }
    if (this.cleanupForks.size >= MAX_PENDING_CLEANUPS) {
      if (!this.forkDeleteUnsupported) {
        this.forkDeleteUnsupported = true
        if (at !== null && at > 0) {
          this.items.notice('warning', '待清理审查分支会话数量已达上限，后续将暂停分支自动审查', at)
        }
      }
      return
    }
    this.cleanupForks.set(this.nextInternalId('delete'), {
      forkSessionId,
      attempts,
      sentAt: null,
      enqueuedAt: at !== null && at > 0 ? at : null
    })
  }

  private clearGoalActivity(): void {
    if (isGoalActivity(this.currentStageActivity())) {
      this.setStageActivity(null)
    }
  }

  private pauseAndFinishGoal(level: 'info' | 'warning', noticeText: string, at: number): void {
    if (this.goal?.status === 'active') {
      this.goal = { ...this.goal, status: 'paused', reason: noticeText }
    }
    this.goalStep = null
    this.clearGoalActivity()
    this.items.notice(level, noticeText, at)
    this.finishOpenTurn('completed', null, at)
  }
}
