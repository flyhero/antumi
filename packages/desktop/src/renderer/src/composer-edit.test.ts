import { afterEach, expect, it, vi } from 'vitest'
import { createRpcClient, MAX_CHAT_IMAGES, type RpcConnection } from '@antumi/protocol'
import { composerDraft, queueEditsOf, saveComposerDraft } from './composer-drafts'
import { editInComposer, takeComposerInsertions } from './composer-insertions'
import { useCore } from './core-store'
import { beginQueuedEdit, recoverQueuedEdit } from './queued-message-edits'

const id = 'chat-with-draft'
const image = (n: number) => ({ id: n.toString(16).padStart(64, '0') + '.png', width: 2, height: 2 })

afterEach(() => {
  takeComposerInsertions(id)
  useCore.setState({ rpc: null, error: null })
  vi.unstubAllGlobals()
})

it('keeps a full draft and refuses to consume an edit carrying another image and reference', () => {
  vi.stubGlobal('localStorage', { setItem: vi.fn() })
  const draft = { text: 'existing draft', images: Array.from({ length: MAX_CHAT_IMAGES }, (_, i) => image(i)), mentions: [] }
  saveComposerDraft(id, draft)
  const incoming = { text: 'a.ts', images: [image(MAX_CHAT_IMAGES)], references: [{ start: 0, end: 4, target: { kind: 'file' as const, path: '/work/a.ts', relative: 'a.ts' } }] }
  expect(editInComposer(id, incoming)).toBe(false)
  expect(composerDraft(id)).toMatchObject(draft)
  expect(takeComposerInsertions(id)).toEqual([])
})

it.each([false, true])('recovers an edit after the reply is lost, dispatched=%s', async (dispatched) => {
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', { setItem: (key: string, value: string) => saved.set(key, value) })
  const id = '8c17166a-1d32-4008-91d4-cbb3f4d09b86'
  const ref = dispatched ? 'dispatched' : 'withdrawn'
  const entry = { ref, text: 'a.ts', images: [image(16)], held: false, references: [{ start: 0, end: 4, target: { kind: 'file' as const, path: '/work/a.ts', relative: 'a.ts' } }] }
  saveComposerDraft(id, { text: 'old draft', images: [image(2)], mentions: [] })
  let calls = 0
  const client = createRpcClient((raw) => {
    const frame = JSON.parse(raw)
    calls++
    expect(frame).toMatchObject({ method: 'conversations.cancelQueued', params: { id, ref, requireQueued: true } })
    expect(JSON.parse(saved.get('antumi.composer-drafts') ?? '{}')[`conversation:${id}`].queueEdits).toEqual([entry])
    if (calls === 1) client.failAll(new Error('connection closed'))
    else if (dispatched) client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'dispatched', data: { reason: 'chat-nothing-queued' } } }))
    else client.receive(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { ok: true } }))
  })
  const rpc: RpcConnection = { ...client, features: ['chat-queue-edit-receipt'], close() {}, closed: Promise.resolve() }
  useCore.setState({ rpc })
  expect(await beginQueuedEdit(id, entry)).toBe(false)
  expect(queueEditsOf(id)).toEqual([entry])
  expect(await recoverQueuedEdit(id, ref)).toBe(!dispatched)
  expect(await recoverQueuedEdit(id, ref)).toBe(false)
  expect(queueEditsOf(id)).toEqual([])
  expect(calls).toBe(2)
  if (dispatched) expect(composerDraft(id)).toMatchObject({ text: 'old draft', images: [image(2)], mentions: [] })
  else expect(composerDraft(id)).toMatchObject({ text: 'old draft\n\na.ts', images: [image(2), image(16)], mentions: [{ start: 11, end: 15, target: entry.references[0]?.target }] })
  expect(takeComposerInsertions(id)).toHaveLength(dispatched ? 0 : 1)
})
