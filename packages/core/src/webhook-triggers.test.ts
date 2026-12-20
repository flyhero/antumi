import { createHmac } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CORE_FEATURES, MAX_WEBHOOK_TRIGGER_DELIVERIES, MOBILE_METHODS, MOBILE_NOTIFICATIONS,
  WebhookTriggerSave, rpcSchemas, type WebhookTriggerList
} from '@antumi/protocol'
import { CredentialStore } from './credential-store'
import { renderTemplate, WebhookTriggers } from './webhook-triggers'

const conversationId = '11111111-1111-4111-8111-111111111111'

it('registers RPCs for computers only, not phones', () => {
  expect(CORE_FEATURES).toContain('webhook-triggers')
  expect(rpcSchemas['webhookTriggers.list']).toBeDefined()
  expect(Object.keys(MOBILE_METHODS).some((key) => key.startsWith('webhookTriggers.'))).toBe(false)
  expect(MOBILE_NOTIFICATIONS.has('webhookTriggers.changed')).toBe(false)
})

describe('renderTemplate', () => {
  const body = { repository: { name: 'antumi' }, action: 'opened', n: 3, flag: true, empty: null }
  it('reads dotted paths, and renders missing ones empty', () => {
    expect(renderTemplate('{{ repository.name }} · {{action}}', body)).toBe('antumi · opened')
    expect(renderTemplate('{{missing}}/{{repository.missing}}', body)).toBe('/')
  })
  it('serializes non-string fields as JSON', () => {
    expect(renderTemplate('{{n}} {{flag}} {{empty}}', body)).toBe('3 true ')
  })
})

describe('WebhookTriggers', () => {
  let dir: string
  let file: string
  let store: CredentialStore
  let service: WebhookTriggers
  let tasks: { title: string; details?: string }[]
  let delivered: { id: string; text: string }[]
  let results: WebhookTriggerList[]
  const target = vi.fn((_id: string) => true)

  function start(): WebhookTriggers {
    return new WebhookTriggers(file, store, {
      changed: (list) => results.push(list),
      createTask: async (fields) => { tasks.push(fields) },
      deliverTo: async (id, text) => { delivered.push({ id, text }) },
      conversationTarget: (id) => target(id)
    })
  }

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    dir = mkdtempSync(path.join(tmpdir(), 'webhook-trigger-'))
    file = path.join(dir, 'webhook-triggers.json')
    store = new CredentialStore(path.join(dir, 'credentials.json'))
    await store.load()
    tasks = []
    delivered = []
    results = []
    target.mockReset().mockImplementation(() => true)
    service = start()
    await service.load()
  })
  afterEach(async () => {
    await service.stop()
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  const first = () => service.list().triggers[0]!
  const acted = () => vi.waitFor(() => {
    if (!tasks.length && !delivered.length) throw new Error('pending')
  })
  const post = async (path: string, body: string, headers: Record<string, string> = {}) =>
    await fetch(`http://127.0.0.1:${service.list().port}${path}`, { method: 'POST', headers, body })

  it('starts the listener with the first enabled trigger, and closes it with the last', async () => {
    expect(service.list().port).toBeNull()
    await service.save(WebhookTriggerSave.parse({ name: 'CI', enabled: false, action: { kind: 'task', title: 'T' } }))
    expect(service.list().port).toBeNull()
    await service.save(WebhookTriggerSave.parse({ id: first().id, name: 'CI', enabled: true, action: { kind: 'task', title: 'T' } }))
    expect(service.list().port).toBeGreaterThan(0)
    await service.delete(first().id)
    expect(service.list().port).toBeNull()
  })

  it('keeps the port on disk so the address survives a restart', async () => {
    await service.save(WebhookTriggerSave.parse({ name: 'CI', action: { kind: 'task', title: 'T' } }))
    const port = service.list().port
    expect(JSON.parse(readFileSync(file, 'utf8')).port).toBe(port)
    await service.stop()
    const next = start()
    try {
      await next.load()
      expect(next.list().port).toBe(port)
    } finally {
      await next.stop()
    }
  })

  it('creates a task from a delivery, with templates filled from the body', async () => {
    await service.save(WebhookTriggerSave.parse({
      name: 'CI', action: { kind: 'task', title: '构建失败：{{repository.name}}', details: '分支 {{ref}}，{{event}}' }
    }))
    const response = await post('/t/' + first().id, JSON.stringify({ repository: { name: 'antumi' }, ref: 'main', event: 'CI 失败' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    await acted()
    expect(tasks).toEqual([{ title: '构建失败：antumi', details: '分支 main，CI 失败' }])
    expect(first().last?.reason).toBe('triggered')
  })

  it('delivers rendered text to a conversation', async () => {
    target.mockImplementation((id) => id === conversationId)
    await service.save(WebhookTriggerSave.parse({
      name: '告警', action: { kind: 'conversation', conversationId, text: '线上告警：{{message}}' }
    }))
    await post('/t/' + first().id, JSON.stringify({ message: '磁盘满了' }))
    await acted()
    expect(delivered).toEqual([{ id: conversationId, text: '线上告警：磁盘满了' }])
  })

  it('refuses a conversation action naming a task or archived conversation', async () => {
    target.mockImplementation(() => false)
    await expect(service.save(WebhookTriggerSave.parse({
      name: '告警', action: { kind: 'conversation', conversationId, text: 'text' }
    }))).rejects.toMatchObject({ reason: 'trigger-conversation' })
    expect(service.list().triggers).toEqual([])
  })

  it('checks the signature, hex and GitHub form alike', async () => {
    await service.save(WebhookTriggerSave.parse({
      name: 'CI', secret: 'test-secret', action: { kind: 'task', title: 'T' }
    }))
    expect(first().hasSecret).toBe(true)
    // The settings file never carries the secret.
    expect(JSON.parse(readFileSync(file, 'utf8')).triggers[0]).not.toHaveProperty('secret')
    const body = JSON.stringify({ ok: 1 })
    const sign = () => createHmac('sha256', 'test-secret').update(body).digest('hex')
    expect((await post('/t/' + first().id, body)).status).toBe(401)
    expect((await post('/t/' + first().id, body, { 'x-antumi-signature': 'nope' })).status).toBe(401)
    expect((await post('/t/' + first().id, body, { 'x-antumi-signature': sign() })).status).toBe(200)
    expect((await post('/t/' + first().id, body, { 'x-hub-signature-256': 'sha256=' + sign() })).status).toBe(200)
    await acted()
    expect(tasks).toHaveLength(2)
    expect(first().last).toMatchObject({ reason: 'triggered' })
    expect(first().last?.status).toBeUndefined()
  })

  it('turns away browser-originated posts, bad JSON, wrong methods and unknown paths', async () => {
    await service.save(WebhookTriggerSave.parse({ name: 'CI', action: { kind: 'task', title: 'T' } }))
    const id = first().id
    expect((await post('/t/' + id, '{}', { origin: 'https://evil.example' })).status).toBe(403)
    expect((await post('/t/' + id, '{}', { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await post('/t/' + id, 'not json')).status).toBe(400)
    expect((await post('/t/00000000-1111-4111-8111-111111111111', '{}')).status).toBe(404)
    expect((await fetch(`http://127.0.0.1:${service.list().port}/t/${id}`)).status).toBe(405)
    expect(tasks).toEqual([])
    expect(first().last).toMatchObject({ reason: 'rejected', status: 400 })
  })

  it('answers once for a delivery id the sender retries', async () => {
    await service.save(WebhookTriggerSave.parse({ name: 'CI', action: { kind: 'task', title: 'T' } }))
    const headers = { 'x-github-delivery': 'd-1' }
    expect((await post('/t/' + first().id, '{"n":1}', headers)).status).toBe(200)
    const duplicate = await post('/t/' + first().id, '{"n":1}', headers)
    expect(await duplicate.json()).toEqual({ ok: true, duplicate: true })
    await acted()
    expect(tasks).toHaveLength(1)
    expect((await post('/t/' + first().id, '{"n":2}', { 'idempotency-key': 'k-1' })).status).toBe(200)
    await acted()
    expect(tasks).toHaveLength(2)
  })

  it('slows a trigger down after twenty deliveries in a minute', async () => {
    await service.save(WebhookTriggerSave.parse({ name: 'CI', action: { kind: 'task', title: 'T' } }))
    for (let n = 0; n < MAX_WEBHOOK_TRIGGER_DELIVERIES; n += 1) {
      expect((await post('/t/' + first().id, '{}')).status).toBe(200)
    }
    expect((await post('/t/' + first().id, '{}')).status).toBe(429)
  })

  it('refuses an oversized body', async () => {
    await service.save(WebhookTriggerSave.parse({ name: 'CI', action: { kind: 'task', title: 'T' } }))
    const response = await post('/t/' + first().id, 'x'.repeat(1024 * 1024 + 2))
    expect(response.status).toBe(413)
    expect(tasks).toEqual([])
  })

  it('runs a sample delivery through the same action, and reports errors', async () => {
    await service.save(WebhookTriggerSave.parse({ name: 'CI', action: { kind: 'task', title: 'Test: {{event}}' } }))
    expect(await service.test(first().id)).toMatchObject({ reason: 'triggered' })
    expect(tasks).toEqual([{ title: 'Test: test' }])
    const broken = new WebhookTriggers(file, store, {
      changed: () => {},
      createTask: async () => { throw new Error('no') },
      deliverTo: async () => {},
      conversationTarget: () => true
    })
    try {
      await broken.load()
      expect(await broken.test(first().id)).toMatchObject({ reason: 'error' })
      expect(broken.list().triggers[0]?.last?.reason).toBe('error')
    } finally {
      await broken.stop()
    }
  })

  it('restores the credentials a save leaves behind when its file write fails', async () => {
    await service.save(WebhookTriggerSave.parse({ name: 'CI', action: { kind: 'task', title: 'T' } }))
    const { id } = first()
    chmodSync(file, 0o444)
    try {
      await expect(service.save(WebhookTriggerSave.parse({
        id, name: 'CI', secret: 's', action: { kind: 'task', title: 'T' }
      }))).rejects.toMatchObject({ reason: 'trigger-storage' })
      expect(service.list().triggers).toHaveLength(1)
      expect(first().hasSecret).toBe(false)
    } finally {
      chmodSync(file, 0o666)
    }
  })
})
