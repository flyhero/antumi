import { z } from 'zod'
import type { ChatReference, ChatTurnState } from '@antumi/protocol'
import { Rejection } from '../../rejection'
import type { ChatImageFile, ChatOutgoing, ChatRecord, ChatStageOptions } from '../../chat-driver'
import { AcpConfigs, valuesOf } from '../acp/acp-schema'
import { AcpDriver } from '../acp/acp-driver'
import { OPENCODE_READ_ONLY_AGENT } from './opencode-config'
import { opencodeDialect } from './opencode-dialect'
import {
  GOAL_USAGE,
  MAX_GOAL_OBJECTIVE,
  MAX_GOAL_ROUNDS,
  MAX_GOAL_STALLS,
  buildGoalContinuationPrompt,
  buildGoalJudgePrompt,
  buildGoalKickoffPrompt,
  describeGoalState,
  parseGoalVerdict,
  parseOpenCodeGoalCommand,
  sameGoalReason,
  type OpenCodeGoalState
} from './opencode-goal'

export const OPENCODE_MODES = opencodeDialect.modes

const INTERNAL_PREFIX = 'opencode-goal-'
const GOAL_CHECKING = '正在检查目标完成情况'

const ForkOpened = z.looseObject({
  sessionId: z.string().optional(),
  configOptions: AcpConfigs.optional()
})
const TextChunk = z.looseObject({
  sessionUpdate: z.literal('agent_message_chunk'),
  content: z.looseObject({ type: z.string(), text: z.string().optional() }).optional()
})
const PromptResponseShape = z.looseObject({
  stopReason: z.string().optional()
})

type GoalStep =
  | { phase: 'fork'; requestId: string; attempt: 1 | 2 }
  | {
      phase: 'configure-fork'
      forkSessionId: string
      attempt: 1 | 2
      pendingConfigs: Array<{ requestId: string; configId: string; value: string }>
    }
  | { phase: 'judge'; requestId: string; forkSessionId: string; attempt: 1 | 2; text: string }
  | { phase: 'continue'; requestId: string; promptText: string }

type ControlOutcome = { state: ChatTurnState; reply: string | null; error: string | null }

const rpc = (id: string, method: string, params: unknown) => ({ jsonrpc: '2.0', id, method, params })

function isGoalActivity(activity: string | null): boolean {
  return activity === GOAL_CHECKING || Boolean(activity?.startsWith('正在执行目标（'))
}

function isContextOverflowError(message: string): boolean {
  return /context.*(overflow|window|limit|exceed|too\s+long|too\s+large)|prompt\s+is\s+too\s+long|maximum\s+context\s+length/i.test(message)
}

export class OpenCodeAcp extends AcpDriver {
  private goal: OpenCodeGoalState | null = null
  private goalStep: GoalStep | null = null
  private pendingControl: ControlOutcome | null = null
  private roundUsedTools = false
  private goalSeq = 0
  private readonly cleanupForks = new Map<string, string>()

  constructor(stageId: string, options: ChatStageOptions) {
    super(opencodeDialect, stageId, options)
  }

  override apply(record: ChatRecord): void {
    if (record.dir === 'exit') {
      this.goalStep = null
      this.pendingControl = null
      this.cleanupForks.clear()
      if (this.goal?.status === 'active') {
        this.goal = { ...this.goal, status: 'paused', reason: '进程已退出' }
      }
      this.clearGoalActivity()
    }
    super.apply(record)
  }

  override due(): unknown[] {
    const base = super.due()
    if (!this.ready() || this.isExited) return base
    const extra: unknown[] = []

    for (const [requestId, forkSessionId] of this.cleanupForks) {
      if (!this.hasRequestInFlight(requestId)) {
        extra.push(rpc(requestId, 'session/delete', { sessionId: forkSessionId }))
      }
    }

    const step = this.goalStep
    if (!step || this.isStoppingTurn || !this.sessionId) return [...base, ...extra]

    if (step.phase === 'fork') {
      if (!this.hasRequestInFlight(step.requestId)) {
        extra.push(rpc(step.requestId, 'session/fork', { cwd: this.stageOptions.cwd, sessionId: this.sessionId, mcpServers: [] }))
      }
    } else if (step.phase === 'configure-fork') {
      const next = step.pendingConfigs[0]
      if (next && !this.hasRequestInFlight(next.requestId)) {
        extra.push(rpc(next.requestId, 'session/set_config_option', { sessionId: step.forkSessionId, configId: next.configId, value: next.value }))
      }
    } else if (step.phase === 'judge' && this.goal) {
      if (!this.hasRequestInFlight(step.requestId)) {
        extra.push(rpc(step.requestId, 'session/prompt', { sessionId: step.forkSessionId, prompt: [{ type: 'text', text: buildGoalJudgePrompt(this.goal.objective) }] }))
      }
    } else if (step.phase === 'continue') {
      if (!this.hasRequestInFlight(step.requestId)) {
        extra.push(rpc(step.requestId, 'session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: step.promptText }] }))
      }
    }

    return [...base, ...extra]
  }

  override send(text: string, images: readonly ChatImageFile[] = [], references?: readonly ChatReference[], literalSlashPrompt?: boolean): ChatOutgoing {
    const literal = this.isLiteralSlash(text, references, literalSlashPrompt)
    const command = parseOpenCodeGoalCommand(text, literal)
    if (!command) return super.send(text, images, references, literalSlashPrompt)

    if (!this.ready() || !this.sessionId) throw new Rejection('chat-starting', 'OpenCode 尚未就绪')
    if (this.hasOpenTurn()) throw new Rejection('chat-busy', 'OpenCode 正在处理上一条消息')
    if (this.isChangingOptions()) throw new Rejection('chat-option-changing', '请等待 OpenCode 确认配置变更')
    if (images.length && !this.supportsImageInput()) throw new Rejection('chat-images-unsupported', '此 OpenCode CLI 不支持图片输入')

    const promptId = `opencode-prompt-${this.nextTurnIndex}`
    const logged = rpc(promptId, 'session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] })

    if (command.kind === 'start') {
      const wire = this.composeExpandedPromptWire(promptId, buildGoalKickoffPrompt(command.objective), images)
      return { wire, logged }
    }
    if (command.kind === 'resume' && this.goal?.status === 'paused') {
      const wire = this.composeExpandedPromptWire(promptId, buildGoalContinuationPrompt(this.goal.objective, ['The user resumed the goal.']), images)
      return { wire, logged }
    }

    // Local /goal control and validation commands use OpenCode's no-op authenticate RPC so the log and turn lifecycle stay synchronous without invoking an LLM turn.
    return {
      wire: rpc(promptId, 'authenticate', { methodId: 'opencode-login' }),
      logged
    }
  }

  override interrupt(): unknown[] {
    if (!this.hasOpenTurn()) throw new Rejection('chat-idle', '没有正在执行的回合')
    const step = this.goalStep
    if (step && (step.phase === 'configure-fork' || step.phase === 'judge')) {
      return this.cancelSessionFrames([step.forkSessionId])
    }
    return super.interrupt()
  }

  protected override onCancelSent(frame: { params?: unknown }, at: number): void {
    const cancelledSession = z.looseObject({ sessionId: z.string().optional() }).safeParse(frame.params).data?.sessionId
    if (cancelledSession && this.sessionId && cancelledSession !== this.sessionId) return
    const step = this.goalStep
    this.goalStep = null
    if (this.goal?.status === 'active') {
      this.goal = { ...this.goal, status: 'paused', reason: '用户已停止执行' }
    }
    this.clearGoalActivity()
    if (step) {
      if (step.phase === 'configure-fork' || step.phase === 'judge') {
        this.enqueueForkDelete(step.forkSessionId)
      }
      this.finishOpenTurn('interrupted', null, at)
    }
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

  protected override onUserPromptSent(text: string, ref: string, literal: boolean): void {
    const command = parseOpenCodeGoalCommand(text, literal)
    if (!command) return

    this.goalStep = null
    this.pendingControl = null

    if (command.kind === 'start') {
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

    if (command.kind === 'resume') {
      if (this.goal?.status === 'paused') {
        this.markStartNoted()
        this.goal = {
          id: this.goal.id,
          objective: this.goal.objective,
          status: 'active',
          rounds: 1,
          maxRounds: this.goal.maxRounds,
          stalls: 0
        }
        this.roundUsedTools = false
        this.setStageActivity(`正在执行目标（第 1/${this.goal.maxRounds} 轮）`)
        return
      }
      this.pendingControl = { state: 'completed', reply: '当前没有已暂停的目标可继续。\n' + GOAL_USAGE, error: null }
      return
    }

    if (command.kind === 'pause') {
      if (this.goal?.status === 'active') {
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

  protected override onSteerAccepted(text: string, literal: boolean): void {
    const command = parseOpenCodeGoalCommand(text, literal)
    if (!command) return
    if (command.kind === 'pause' && this.goal?.status === 'active') {
      this.goal = { ...this.goal, status: 'paused', reason: '用户已暂停目标' }
      this.clearGoalActivity()
    } else if (command.kind === 'clear') {
      this.goal = null
      this.clearGoalActivity()
    }
  }

  protected override onForeignSessionUpdate(sessionId: string, update: unknown): void {
    if (this.goalStep?.phase !== 'judge' || this.goalStep.forkSessionId !== sessionId) return
    const chunk = TextChunk.safeParse(update)
    if (chunk.success && chunk.data.content?.text) {
      this.goalStep.text += chunk.data.content.text
    }
  }

  protected override onInternalRequestSent(frame: { id?: string | number; method?: string }, at: number): void {
    const id = frame.id !== undefined ? String(frame.id) : ''
    if (this.cleanupForks.has(id)) {
      this.cleanupForks.delete(id)
      return
    }
    if (this.goalStep?.phase === 'continue' && this.goalStep.requestId === id) {
      this.goalStep = null
      this.rebindTurnRequest(id, at)
    }
  }

  protected override onTurnPromptEnding(state: ChatTurnState, error: string | null): void {
    this.goalStep = null
    this.pendingControl = null
    if (this.goal?.status === 'active') {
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
      if (control.state !== outcome.state || control.error !== outcome.error) {
        this.finishOpenTurn(control.state, control.error, at)
        return true
      }
      return false
    }

    if (!this.goal) {
      this.clearGoalActivity()
      return false
    }

    if (outcome.state !== 'completed') {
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
      this.clearGoalActivity()
      return false
    }

    if (this.goal.rounds >= this.goal.maxRounds) {
      this.goal = { ...this.goal, status: 'paused', reason: `已达到最大轮数上限（${this.goal.maxRounds} 轮）` }
      this.clearGoalActivity()
      this.items.notice('warning', `目标已暂停：已达到最大轮数上限（${this.goal.maxRounds} 轮），可发送 /goal resume 继续执行`, at)
      return false
    }

    if (!this.supportsSessionFork) {
      this.goal = { ...this.goal, status: 'paused', reason: '当前 OpenCode 环境不支持分支会话审查' }
      this.clearGoalActivity()
      this.items.notice('info', '当前 OpenCode 版本不支持分支会话审查，已完成本轮执行并暂停目标；可发送 /goal resume 继续下一轮', at)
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
    if (id.startsWith(`${INTERNAL_PREFIX}delete-`)) return

    const step = this.goalStep
    if (!step || !this.hasOpenTurn()) return

    if (step.phase === 'fork' && step.requestId === id) {
      const opened = !frame.error ? ForkOpened.safeParse(frame.result ?? {}) : null
      const forkSessionId = opened?.success ? opened.data.sessionId : undefined
      if (!forkSessionId) {
        this.pauseAndFinishGoal('warning', `目标已暂停：无法创建审查分支（${frame.error?.message ?? '未返回会话 ID'}），可发送 /goal resume 继续`, at)
        return
      }

      const configs = opened?.data?.configOptions ?? []
      const pendingConfigs: Array<{ requestId: string; configId: string; value: string }> = []
      const wantedModel = this.currentOption('model')
      const forkModel = configs.find((entry) => entry.category === 'model')
      if (wantedModel && forkModel && forkModel.currentValue !== wantedModel && valuesOf(forkModel).some((opt) => opt.value === wantedModel)) {
        pendingConfigs.push({ requestId: this.nextInternalId('cfg'), configId: forkModel.id, value: wantedModel })
      }
      const forkMode = configs.find((entry) => entry.category === 'mode')
      const safeMode = forkMode ? [OPENCODE_READ_ONLY_AGENT, 'plan'].find((candidate) => valuesOf(forkMode).some((opt) => opt.value === candidate)) : undefined
      if (forkMode && safeMode && forkMode.currentValue !== safeMode) {
        pendingConfigs.push({ requestId: this.nextInternalId('cfg'), configId: forkMode.id, value: safeMode })
      }

      if (pendingConfigs.length > 0) {
        this.goalStep = { phase: 'configure-fork', forkSessionId, attempt: step.attempt, pendingConfigs }
      } else {
        this.goalStep = { phase: 'judge', requestId: this.nextInternalId('judge'), forkSessionId, attempt: step.attempt, text: '' }
      }
      return
    }

    if (step.phase === 'configure-fork' && step.pendingConfigs[0]?.requestId === id) {
      step.pendingConfigs.shift()
      if (step.pendingConfigs.length === 0) {
        this.goalStep = { phase: 'judge', requestId: this.nextInternalId('judge'), forkSessionId: step.forkSessionId, attempt: step.attempt, text: '' }
      }
      return
    }

    if (step.phase === 'judge' && step.requestId === id) {
      this.enqueueForkDelete(step.forkSessionId)
      this.recordSegmentTokens(frame.result)

      if (!this.goal || this.goal.status !== 'active') {
        this.goalStep = null
        this.clearGoalActivity()
        this.finishOpenTurn('completed', null, at)
        return
      }

      if (frame.error) {
        if (isContextOverflowError(frame.error.message)) {
          this.pauseAndFinishGoal('warning', '目标审查超出模型上下文窗口，目标已暂停；可先发送 /compact 压缩上下文后再发送 /goal resume 继续', at)
        } else {
          this.pauseAndFinishGoal('warning', `目标审查失败，目标已暂停：${frame.error.message}`, at)
        }
        return
      }

      const stop = PromptResponseShape.safeParse(frame.result).data?.stopReason
      if (stop === 'cancelled' || this.isStoppingTurn) {
        this.goal = { ...this.goal, status: 'paused', reason: '用户已停止执行' }
        this.goalStep = null
        this.clearGoalActivity()
        this.finishOpenTurn('interrupted', null, at)
        return
      }

      const verdict = parseGoalVerdict(step.text)
      if (!verdict) {
        if (step.attempt === 1) {
          this.goalStep = { phase: 'fork', requestId: this.nextInternalId('fork'), attempt: 2 }
          return
        }
        this.pauseAndFinishGoal('warning', '目标已暂停：未能解析目标完成检查结果，可发送 /goal resume 继续', at)
        return
      }

      if (verdict.verdict === 'done') {
        this.goal = { ...this.goal, status: 'complete', reason: verdict.reason }
        this.goalStep = null
        this.clearGoalActivity()
        this.items.notice('info', `目标已达成：${verdict.reason}`, at)
        this.finishOpenTurn('completed', null, at)
        return
      }

      if (verdict.verdict === 'blocked' || verdict.verdict === 'paused') {
        this.goal = { ...this.goal, status: 'paused', reason: verdict.reason }
        this.goalStep = null
        this.clearGoalActivity()
        this.items.notice('info', `目标已暂停：${verdict.reason}`, at)
        this.finishOpenTurn('completed', null, at)
        return
      }

      const stalled = sameGoalReason(this.goal.reason, verdict.reason) || !this.roundUsedTools
      const stalls = stalled ? this.goal.stalls + 1 : 0
      if (stalls >= MAX_GOAL_STALLS) {
        this.goal = { ...this.goal, status: 'paused', stalls, reason: `连续未取得进展：${verdict.reason}` }
        this.goalStep = null
        this.clearGoalActivity()
        this.items.notice('warning', `目标已暂停（连续 ${stalls} 轮未取得实质进展）：${verdict.reason}`, at)
        this.finishOpenTurn('completed', null, at)
        return
      }

      const rounds = this.goal.rounds + 1
      this.goal = { ...this.goal, rounds, stalls, reason: verdict.reason }
      this.roundUsedTools = false
      const promptText = buildGoalContinuationPrompt(this.goal.objective, [
        verdict.reason,
        verdict.nextStep ? `Next step: ${verdict.nextStep}` : undefined
      ])
      this.goalStep = { phase: 'continue', requestId: this.nextInternalId('continue'), promptText }
      this.setStageActivity(`正在执行目标（第 ${rounds + 1}/${this.goal.maxRounds} 轮）`)
    }
  }

  private nextInternalId(kind: string): string {
    return `${INTERNAL_PREFIX}${kind}-${++this.goalSeq}`
  }

  private enqueueForkDelete(forkSessionId: string): void {
    this.cleanupForks.set(this.nextInternalId('delete'), forkSessionId)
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
