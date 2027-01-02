import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createLineDecoder, DaemonRequest, daemonSchemas } from '@antumi/protocol/node'
import { AgentTemps } from './agent-temp'
import { WorktreeRoots } from './worktree-roots'
import { TaskStore } from './task-store'
import { DaemonClient } from './daemon-client'

describe('daemon method discovery', () => {
  const close: (() => Promise<void>)[] = []

  afterEach(async () => {
    for (const cleanup of close.splice(0).reverse()) await cleanup()
  })

  async function connect(cleanPipe: boolean, managed = false) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'antumi-probe-'))
    const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\antumi-probe-${randomUUID()}` : path.join(root, 'd.sock')
    const startProcess = vi.fn(() => ({ sessionId: 'never-started' }))
    const requests: unknown[] = []
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('data', createLineDecoder((line) => {
        const request = DaemonRequest.parse(JSON.parse(line))
        requests.push(request)
        const reply = (body: object) => socket.write(`${JSON.stringify({ id: request.id, ...body })}\n`)
        if (request.method === 'info') {
          reply({ result: { version: '0.21.7-beta.3', pid: 42, features: ['agent-cli-maintenance'] } })
        } else if (request.method === 'spawnPipeClean' && cleanPipe) {
          const params = daemonSchemas.spawnPipeClean.params.safeParse(request.params)
          if (params.success) reply({ result: startProcess() })
          else reply({ error: params.error.message })
        } else if (request.method === 'spawnPipe') {
          // As a daemon from before TRAE: its agent enum lacks it, and zod says so at the field.
          const params = z.object({ agent: z.enum(['claude', 'codex']).optional(), cwd: z.string() }).safeParse(request.params)
          if (!params.success) reply({ error: params.error.message })
          else if (params.data.cwd === 'refuse') reply({ error: managed ? 'daemon-retiring' : 'refused' })
          else reply({ result: { sessionId: 'pipe-1' } })
        } else {
          reply({ error: 'unknown-method' })
        }
      }))
    })
    close.push(async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(root, { recursive: true, force: true })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
    const db = path.join(root, 'test.db')
    if (managed) new TaskStore(db).close()
    const temps = managed ? new AgentTemps(db, new WorktreeRoots(path.join(realpathSync(root), 'temp')), () => {}, undefined, async () => null) : undefined
    if (temps) close.push(async () => temps.close())
    const client = new DaemonClient(socketPath, temps)
    close.push(async () => client.stop())
    const connected = new Promise<void>((resolve) => client.onConnect(resolve))
    const accepted = new Promise<void>((resolve) => server.once('connection', () => resolve()))
    client.start()
    await Promise.all([connected, accepted])
    return { client, startProcess, requests, sockets, temps }
  }

  it('sends the same private temp location on clean and legacy agent launches, reclaiming refused launches', async () => {
    const { client, requests, temps } = await connect(true, true)
    const launch = { command: 'stub', args: [], cwd: 'test', env: { TEMP: 'old', KEEP: 'yes' } }
    await client.request('spawnPipeClean', { ...launch, agent: 'codex' })
    await client.request('spawnPipe', { ...launch, agent: 'trae' })
    await expect(client.request('spawnPipe', { ...launch, agent: 'claude', cwd: 'refuse' })).rejects.toThrow()
    const [first, legacy, retry, refused] = requests.map((request) => daemonSchemas.spawnPipe.params.parse(DaemonRequest.parse(request).params))
    for (const params of [first, legacy, retry]) {
      expect(params?.env).toMatchObject({ KEEP: 'yes', TEMP: params?.env.TMP, TMPDIR: params?.env.TMP })
      expect(params?.unsetEnv).toEqual(['TEMP', 'TMP', 'TMPDIR'])
      expect(existsSync(params!.env.TMP!)).toBe(true)
    }
    expect(legacy?.tempId).toBe(retry?.tempId)
    expect(first?.tempId).not.toBe(legacy?.tempId)
    await expect.poll(async () => (await temps?.list())?.entries.length).toBe(2)
    expect(existsSync(refused!.env.TEMP!)).toBe(false)
  })

  it('isolates project commands carrying a core-owned purpose without changing a user launch', async () => {
    const { client, requests, temps } = await connect(true, true)
    const launch = { command: 'stub', args: [], cwd: 'test', env: { TMP: 'old' } }
    await client.request('spawnPipe', { ...launch, tempSource: 'check' })
    await client.request('spawnPipeClean', launch)
    const [check, plain] = requests.map((request) => daemonSchemas.spawnPipe.params.parse(DaemonRequest.parse(request).params))
    expect(check?.tempId).toBeDefined()
    expect(check?.env.TMP).not.toBe('old')
    expect(plain?.tempId).toBeUndefined()
    expect(plain?.env.TMP).toBe('old')
    expect((await temps?.list())?.entries[0]?.agent).toBe('check')
  })

  it('recognizes an implemented method without a feature flag, without starting a process', async () => {
    const { client, startProcess, requests } = await connect(true)
    expect((await client.request('info', {})).features).not.toContain('clean-pipe')
    await expect(client.supports('spawnPipeClean')).resolves.toBe(true)
    expect(startProcess).not.toHaveBeenCalled()
    expect(requests).toContainEqual({ id: 2, method: 'spawnPipeClean', params: null })
  })

  it('recognizes a daemon that truly predates the method', async () => {
    const { client, startProcess } = await connect(false)
    await expect(client.supports('spawnPipeClean')).resolves.toBe(false)
    expect(startProcess).not.toHaveBeenCalled()
  })

  it('starts an agent an older daemon does not know, unmarked, and nothing else', async () => {
    const { client, requests } = await connect(false)
    const launch = { command: 'traecli', args: ['acp', 'serve'], cwd: '/tmp', env: {} }
    const started = await client.request('spawnPipe', { ...launch, agent: 'trae' })
    expect(started).toEqual({ sessionId: 'pipe-1' })
    const spawns = requests.filter((request) => (request as { method: string }).method === 'spawnPipe').map((request) => (request as { params: unknown }).params)
    expect(spawns).toEqual([{ ...launch, agent: 'trae' }, launch])
    // Any other refusal stands.
    await expect(client.request('spawnPipe', { ...launch, agent: 'claude', cwd: 'refuse' })).rejects.toMatchObject({ reason: expect.stringContaining('refused') })
  })

  it('does not mistake a disconnected daemon for an unsupported method', async () => {
    const { client, sockets } = await connect(true)
    const disconnected = new Promise<void>((resolve) => {
      for (const socket of sockets) socket.once('close', resolve)
    })
    client.stop()
    await disconnected
    await expect(client.supports('spawnPipeClean')).rejects.toMatchObject({ reason: 'daemon-unavailable' })
  })
})

describe('stopping the daemon client', () => {
  async function daemon() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'antumi-stop-'))
    const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\antumi-stop-${randomUUID()}` : path.join(root, 'd.sock')
    const sockets = new Set<net.Socket>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    const client = new DaemonClient(socketPath)
    const connected = vi.fn()
    client.onConnect(connected)
    const close = async () => {
      client.stop()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(root, { recursive: true, force: true })
    }
    return { client, connected, sockets, close }
  }

  it('does not connect again after a drop once stopped', async () => {
    const { client, connected, sockets, close } = await daemon()
    try {
      client.start()
      await vi.waitFor(() => expect([connected.mock.calls.length, sockets.size]).toEqual([1, 1]))
      for (const socket of sockets) socket.destroy()
      await vi.waitFor(() => expect(() => client.assertConnected()).toThrow())
      client.stop()
      // Past the second it waits before connecting again.
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      expect(connected).toHaveBeenCalledTimes(1)
    } finally {
      await close()
    }
  })

  it('drops a connection still being made when stopped', async () => {
    const { client, connected, sockets, close } = await daemon()
    try {
      client.start()
      client.stop()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(connected).not.toHaveBeenCalled()
      expect(sockets.size).toBe(0)
    } finally {
      await close()
    }
  })
})
