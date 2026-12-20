import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  MAX_WEBHOOK_TRIGGERS, MAX_WEBHOOK_TRIGGER_DELIVERIES, WebhookTrigger, WebhookTriggerList, WebhookTriggerSave,
  type WebhookTriggerResult
} from '@antumi/protocol'
import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'
import type { CredentialStore } from './credential-store'
import { Rejection } from './rejection'
import { signatureMatches, startTriggerListener, type TriggerDelivery, type TriggerListener } from './webhook-trigger-server'

const TriggerSettings = WebhookTrigger.omit({ hasSecret: true })
type Settings = z.infer<typeof TriggerSettings>
const File = z.object({ version: z.literal(1), port: z.number().int().nullable(), triggers: z.array(TriggerSettings).max(MAX_WEBHOOK_TRIGGERS) })

// One minute, sliding: a trigger that is delivered more often than this is told to slow down.
const RATE_WINDOW_MS = 60_000
// Delivery ids remembered per trigger, so a sender that retries does not run its action twice.
const REMEMBERED_DELIVERIES = 200

// `{{field.path}}` reads one field of the delivery's JSON body; a missing one renders empty.
export function renderTemplate(template: string, body: unknown): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, path: string) => {
    let value: unknown = body
    for (const segment of path.split('.')) {
      if (value === null || typeof value !== 'object') return ''
      value = (value as Record<string, unknown>)[segment]
    }
    if (value === null || value === undefined) return ''
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
}

type Destination = {
  settings: Settings
  // Arrival times inside the current rate window.
  arrivals: number[]
  readonly seen: Map<string, number>
}

type Options = {
  changed: (list: WebhookTriggerList) => void
  createTask: (fields: { title: string; details?: string }) => Promise<unknown>
  deliverTo: (conversationId: string, text: string) => Promise<void>
  // A delivery may only name a plain conversation: not a task's, not an archived one.
  conversationTarget: (id: string) => boolean
}

export class WebhookTriggers {
  private readonly triggers = new Map<string, Destination>()
  private readonly credentials: CredentialStore
  private readonly options: Options
  private readonly file: string
  private writes: Promise<unknown> = Promise.resolve()
  private listener?: TriggerListener
  private ensuring: Promise<void> = Promise.resolve()
  private port: number | null = null

  constructor(file: string, credentials: CredentialStore, options: Options) {
    this.file = file
    this.credentials = credentials
    this.options = options
  }

  async load(): Promise<void> {
    const raw = await readJsonIfExists(this.file)
    if (raw === undefined) return
    const file = File.parse(raw)
    this.port = file.port
    for (const settings of file.triggers) this.triggers.set(settings.id, { settings, arrivals: [], seen: new Map() })
    await this.ensure()
  }

  async stop(): Promise<void> {
    await this.writes
    const listener = this.listener
    this.listener = undefined
    await listener?.close()
    this.triggers.clear()
  }

  list(): WebhookTriggerList {
    return {
      port: this.port,
      triggers: Array.from(this.triggers.values(), ({ settings }) => ({
        ...settings, hasSecret: !!this.credentials.get('webhook-trigger', settings.id)?.payload.secret
      }))
    }
  }

  save(input: WebhookTriggerSave): Promise<void> {
    return this.write(async () => {
      const old = input.id ? this.get(input.id) : undefined
      if (!old && this.triggers.size >= MAX_WEBHOOK_TRIGGERS) throw new Rejection('trigger-limit')
      const id = input.id ?? randomUUID()
      if (input.action.kind === 'conversation' && (!this.options.conversationTarget(input.action.conversationId))) {
        throw new Rejection('trigger-conversation')
      }
      const record = this.credentials.get('webhook-trigger', id)
      const secret = input.secret === undefined && old ? record?.payload.secret : input.secret || undefined
      const settings: Settings = {
        id, name: input.name, enabled: input.enabled, action: input.action,
        last: old?.settings.last ?? null
      }
      if (secret) {
        await this.credentials.set('webhook-trigger', id, { kind: 'webhook-trigger', payload: { secret }, account: null, updatedAt: Date.now() })
      } else if (record) {
        await this.credentials.delete('webhook-trigger', id)
      }
      this.triggers.set(id, { settings, arrivals: [], seen: new Map() })
      try {
        await this.persist()
      } catch (error) {
        this.triggers.delete(id)
        if (old) this.triggers.set(id, old)
        if (record) await this.credentials.set('webhook-trigger', id, record)
        else await this.credentials.delete('webhook-trigger', id)
        throw error
      }
      await this.ensure()
    })
  }

  delete(id: string): Promise<void> {
    return this.write(async () => {
      const old = this.get(id)
      this.triggers.delete(id)
      // A clean slate also frees the address: the next trigger takes a fresh one.
      if (!this.triggers.size) this.port = null
      try {
        await this.credentials.delete('webhook-trigger', id)
        await this.persist()
      } catch (error) {
        this.triggers.set(id, old)
        throw error
      }
      await this.ensure()
    })
  }

  // A sample delivery through the same checks and the same action, awaited so the caller
  // learns what it did.
  async test(id: string): Promise<WebhookTriggerResult> {
    const trigger = this.get(id)
    return await this.act(trigger, { event: 'test', message: 'Antumi 触发器测试投递' })
  }

  private get(id: string): Destination {
    const trigger = this.triggers.get(id)
    if (!trigger) throw new Rejection('trigger-missing')
    return trigger
  }

  // Serializes settings writes; a delivery never holds an edit up, so it never awaits one.
  private write(change: () => Promise<void>): Promise<void> {
    const next = this.writes.then(change).catch((error: unknown) => {
      throw error instanceof Rejection ? error : new Rejection('trigger-storage')
    })
    this.writes = next.catch(() => {})
    return next
  }

  private persist(): Promise<void> {
    return writePrivateJson(this.file, {
      version: 1, port: this.port, triggers: Array.from(this.triggers.values(), ({ settings }) => settings)
    })
  }

  private record(trigger: Destination, result: WebhookTriggerResult): void {
    trigger.settings = { ...trigger.settings, last: result }
    void this.write(() => this.persist()).catch(() => console.warn('[antumi-core] trigger', trigger.settings.id, 'storage'))
    this.options.changed(this.list())
  }

  // Starts the listener when a trigger is enabled, closes it when none is. One at a time.
  private ensure(): Promise<void> {
    this.ensuring = this.ensuring.then(() => this.ensureOnce()).catch(() => {})
    return this.ensuring
  }

  private async ensureOnce(): Promise<void> {
    const wanted = [...this.triggers.values()].some(({ settings }) => settings.enabled)
    if (wanted && !this.listener) {
      const route = (delivery: TriggerDelivery) => this.route(delivery)
      try {
        this.listener = await startTriggerListener({ port: this.port ?? 0, route })
      } catch {
        // The stored port is taken now; take a fresh one and keep the new address.
        this.listener = await startTriggerListener({ port: 0, route })
      }
      if (this.listener.port !== this.port) {
        this.port = this.listener.port
        // Not through the write queue: ensure may run inside one, and would wait on itself.
        await writePrivateJson(this.file, {
          version: 1, port: this.port, triggers: Array.from(this.triggers.values(), ({ settings }) => settings)
        }).catch(() => console.warn('[antumi-core] trigger port storage'))
      }
    } else if (!wanted && this.listener) {
      const listener = this.listener
      this.listener = undefined
      await listener.close()
    }
    this.options.changed(this.list())
  }

  // Answers the caller before the action runs: a conversation may take longer to start
  // than a sender waits for its answer.
  private async route(delivery: TriggerDelivery): Promise<{ status: number; body: unknown }> {
    const trigger = this.triggers.get(delivery.id)
    if (!trigger || !trigger.settings.enabled) return { status: 404, body: { ok: false, error: 'unknown-trigger' } }
    // A web page can POST at localhost without reading the answer; integrations never send these.
    if (delivery.headers.origin || delivery.headers['sec-fetch-site']) {
      return { status: 403, body: { ok: false, error: 'browser-origin' } }
    }
    if (!this.admit(trigger)) return { status: 429, body: { ok: false, error: 'rate-limited' } }
    let body: unknown
    try {
      body = JSON.parse(delivery.raw.toString('utf8'))
    } catch {
      this.record(trigger, { at: Date.now(), reason: 'rejected', status: 400 })
      return { status: 400, body: { ok: false, error: 'bad-json' } }
    }
    const secret = this.credentials.get('webhook-trigger', delivery.id)?.payload.secret
    if (secret && !signatureMatches(delivery.raw, secret, delivery.headers)) {
      this.record(trigger, { at: Date.now(), reason: 'rejected', status: 401 })
      return { status: 401, body: { ok: false, error: 'signature' } }
    }
    const key = delivery.headers['x-github-delivery'] ?? delivery.headers['idempotency-key']
    const delivered = Array.isArray(key) ? key[0] : key
    if (delivered) {
      if (trigger.seen.has(delivered)) return { status: 200, body: { ok: true, duplicate: true } }
      trigger.seen.set(delivered, Date.now())
      if (trigger.seen.size > REMEMBERED_DELIVERIES) {
        const oldest = trigger.seen.keys().next().value
        if (oldest !== undefined) trigger.seen.delete(oldest)
      }
    }
    void this.act(trigger, body)
    return { status: 200, body: { ok: true } }
  }

  private admit(trigger: Destination): boolean {
    const now = Date.now()
    trigger.arrivals = trigger.arrivals.filter((at) => now - at < RATE_WINDOW_MS)
    if (trigger.arrivals.length >= MAX_WEBHOOK_TRIGGER_DELIVERIES) return false
    trigger.arrivals.push(now)
    return true
  }

  private async act(trigger: Destination, body: unknown): Promise<WebhookTriggerResult> {
    const { action, name } = trigger.settings
    try {
      if (action.kind === 'task') {
        const title = renderTemplate(action.title, body).trim().slice(0, 200) || name
        const details = action.details ? renderTemplate(action.details, body).slice(0, 12_000) : undefined
        await this.options.createTask({ title, ...(details ? { details } : {}) })
      } else {
        const text = renderTemplate(action.text, body).trim().slice(0, 12_000) || name
        await this.options.deliverTo(action.conversationId, text)
      }
    } catch {
      console.warn('[antumi-core] trigger', name, 'action failed')
      const result = { at: Date.now(), reason: 'error' } as const
      this.record(trigger, result)
      return result
    }
    const result = { at: Date.now(), reason: 'triggered' } as const
    this.record(trigger, result)
    return result
  }
}
