import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { exactJson } from './json-lines'

// An agent can stop waiting without deciding whether the operation stopped.
// Receipts belong to one MCP connection. They never reach the remote server.
export const resultTool = {
  name: 'antumi_pending_result',
  description: '按回执查询本连接中暂未返回的工具结果。只查询，不会重新执行。不要连续轮询。',
  inputSchema: { type: 'object', properties: { receipt: { type: 'string' } }, required: ['receipt'], additionalProperties: false },
  annotations: { readOnlyHint: true }
}

export const unknownResult = 'MCP 请求未收到完整响应，执行结果未知。请先核实结果，不要自动重试。'
const text = (value: string, isError = false) => ({ content: [{ type: 'text', text: value }], isError })
const notice = (tool: string, receipt: string, ready = false) => {
  const state = ready ? '原调用已返回，结果等待读取。' : '尚未收到最终结果，已保留原调用，执行结果未知。'
  return text(`${state}不要重新执行或连续轮询。请在本连接调用 ${tool}，参数 ${JSON.stringify({ receipt })}。`)
}
const current = new AsyncLocalStorage<() => boolean>()
export const currentTool = () => current.getStore()

// Do not retain the arguments of a side-effecting tool. Ignore object key order
// and transport metadata, including the per-attempt progress token.
export function operationKey(name: string, args: unknown): string {
  return createHash('sha256').update(JSON.stringify([name, args ?? {}], (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)).digest('hex')
}

type Entry = { key?: string; value?: string; timer?: ReturnType<typeof setTimeout> }

export class DeferredResults {
  private readonly entries = new Map<string, Entry>()
  private tool = resultTool.name

  // Preserve a real tool that happens to have the helper's name.
  advertised(names: Set<unknown>) {
    while (names.has(this.tool)) this.tool += '_'
    return { ...resultTool, name: this.tool }
  }

  handles(name: string): boolean { return this.tool === name }

  // A repeated call while the first result is outstanding must not run again.
  lookup(name: string, args: unknown, key: string): unknown {
    if (name === this.tool) {
      const id = args && typeof args === 'object' && 'receipt' in args ? args.receipt : undefined
      const entry = typeof id === 'string' ? this.entries.get(id) : undefined
      if (typeof id !== 'string' || !entry) return text('当前连接没有这张回执，可能已过期。请核实原操作，不要自动重试。', true)
      if (entry.value === undefined) return notice(this.tool, id)
      entry.key = undefined
      return exactJson(entry.value)
    }
    for (const [id, entry] of this.entries) {
      if (entry.key === key) return notice(this.tool, id, entry.value !== undefined)
    }
    return undefined
  }

  retain(key: string) {
    // Never evict a running operation to make room for another one.
    if (this.entries.size >= 16) {
      const read = [...this.entries].find(([, item]) => item.key === undefined)
      if (!read) return undefined
      clearTimeout(read[1].timer)
      this.entries.delete(read[0])
    }
    const id = randomUUID()
    const entry: Entry = { key }
    this.entries.set(id, entry)
    return {
      notice: notice(this.tool, id),
      finish: (result: unknown) => {
        if (!this.entries.has(id) || entry.value !== undefined) return
        const data = JSON.stringify(result ?? text(unknownResult, true))
        entry.value = Buffer.byteLength(data) <= 2 * 1024 * 1024 ? data
          : JSON.stringify(text('原调用已返回，结果过大，未缓存。请在原服务中核实，不要重新执行。', true))
        // Retention starts at completion. Silence alone cannot expire live work.
        entry.timer = setTimeout(() => this.entries.delete(id), 60 * 60_000).unref()
      }
    }
  }

  // Only the foreground promise settles on silence. The underlying handler
  // keeps its original RPC and sends its final result to this receipt.
  async run(name: string, args: unknown, start: () => Promise<unknown>): Promise<unknown> {
    const key = operationKey(name, args)
    const known = this.lookup(name, args, key)
    if (known !== undefined) return known
    return new Promise((resolve, reject) => {
      let saved: ReturnType<DeferredResults['retain']>
      const detach = () => {
        if (saved) return true
        saved = this.retain(key)
        if (saved) resolve(saved.notice)
        return !!saved
      }
      current.run(detach, start).then(
        (value) => saved ? saved.finish(value) : resolve(value),
        (error: unknown) => saved ? saved.finish(undefined) : reject(error)
      )
    })
  }

  close(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.timer)
    this.entries.clear()
  }
}
