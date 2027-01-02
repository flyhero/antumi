import { execFileSync } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { AgentProfile, type Channel } from '@antumi/protocol'
import { AttachmentStore } from './attachment-store'
import { discordConnector, discordText } from './channel-discord'
import { CONNECTORS, ChannelGateway } from './channel-gateway'
import { CoreToChannelGateway } from './channel-gateway-ipc'
import { ChannelService } from './channel-service'
import { ChannelStore } from './channel-store'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { CredentialStore } from './credential-store'
import { fakeChatDaemon } from './fake-chat-agent'
import { until } from './fake-connection'
import { pngBytes } from './image-fixtures'
import { ProjectRegistry } from './project-registry'
import { TaskStore } from './task-store'

// The whole way in one process, as channel-link.test.ts does for Slack: a Discord that is an HTTP
// and WebSocket server here, the real connector, gateway and channel service, and a fake agent.

const BOT = '900'
const GUILD = '1'
const CHANNEL = '21'
const THREAD = '31'
const TOKEN = 'good'

type Call = { method: string; path: string; authorization: string; body: Record<string, unknown> }
type Frame = { op: number; d: unknown }
// What the next call to a path gets instead: an answer, or none (after doing it, or without).
type Upset = { path: RegExp; method?: string; status?: number; body?: unknown; headers?: Record<string, string>; cut?: 'before' | 'after' }

function fakeDiscord() {
  const calls: Call[] = []
  const frames: Frame[] = []
  const posted: { channel: string; body: Record<string, unknown> }[] = []
  const nonces = new Map<string, string>()
  const sockets = new Set<WebSocket>()
  const upsets: Upset[] = []
  const png = Buffer.from(pngBytes(8, 8))
  const state = {
    beat: 40, acks: true, starts: 1000, guilds: [GUILD], closeIdentify: 0, resumable: true, connections: [] as string[], closes: [] as number[], fileRequests: [] as string[],
    // Channels as Discord keeps them, threads among them.
    channels: new Map<string, { type: number; parent_id: string | null }>([[CHANNEL, { type: 0, parent_id: null }], ['22', { type: 0, parent_id: null }], [THREAD, { type: 11, parent_id: CHANNEL }], ['32', { type: 11, parent_id: '22' }]]),
    members: new Set(['11', '12'])
  }
  let sequence = 0
  let ids = 5000
  const read = (request: IncomingMessage) => new Promise<string>((resolve) => {
    let body = ''
    request.on('data', (chunk) => { body += String(chunk) })
    request.on('end', () => resolve(body))
  })
  const http = createServer((request, response) => {
    const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(status === 204 ? undefined : JSON.stringify(value))
    }
    void read(request).then((raw) => {
      const url = request.url ?? ''
      const authorization = request.headers.authorization ?? ''
      if (url.startsWith('/files/')) {
        state.fileRequests.push(`${url} ${authorization}`)
        if (url.endsWith('moved.png')) return json({}, 302, { location: `${origin()}/files/a.png` })
        if (url.endsWith('huge.png')) { response.writeHead(200, { 'content-type': 'image/png', 'content-length': String(1024 ** 3) }); return response.write('x') }
        response.writeHead(200, { 'content-type': url.endsWith('page.png') ? 'text/html' : 'image/png' })
        return response.end(png)
      }
      const at = url.replace('/api', '')
      const method = request.method ?? ''
      const body: Record<string, unknown> = raw ? JSON.parse(raw) : {}
      calls.push({ method, path: at, authorization, body })
      if (authorization !== `Bot ${TOKEN}`) return json({ message: '401: Unauthorized', code: 0 }, 401)
      const index = upsets.findIndex((each) => each.path.test(at) && (!each.method || each.method === method))
      const upset = index < 0 ? undefined : upsets.splice(index, 1)[0]
      if (upset?.cut === 'before') return void request.socket.destroy()
      if (upset?.status) return json(upset.body ?? {}, upset.status, upset.headers)
      const answer = (value: unknown, status = 200) => (upset?.cut === 'after' ? void request.socket.destroy() : json(value, status))
      if (at === '/gateway/bot') return answer({ url: `ws://127.0.0.1:${port()}/gateway`, shards: 1, session_start_limit: { total: 1000, remaining: state.starts, reset_after: 200, max_concurrency: 1 } })
      const [, kind, id = '', what, message = '', then] = at.split('/')
      if (kind === 'guilds') return state.members.has(message) ? answer({ user: { id: message } }) : json({ message: 'Unknown Member', code: 10007 }, 404)
      if (kind !== 'channels') return json({ code: 0 }, 404)
      const channel = state.channels.get(id)
      if (!channel) return json({ message: 'Unknown Channel', code: 10003 }, 404)
      if (!what) return answer({ id, ...channel })
      if (then === 'reactions') return answer(null, 204)
      if (then === 'threads') {
        // Named after its message, and one only.
        if (state.channels.has(message)) return json({ code: 160004 }, 400)
        state.channels.set(message, { type: 11, parent_id: id })
        return answer({ id: message, type: 11, parent_id: id }, 201)
      }
      const nonce = `${id} ${String(body.nonce)}`
      const same = body.enforce_nonce ? nonces.get(nonce) : undefined
      if (same) return answer({ id: same })
      if (String(body.content).length > 2000) return json({ code: 50035 }, 400)
      ids += 1
      nonces.set(nonce, String(ids))
      posted.push({ channel: id, body })
      return answer({ id: String(ids) })
    })
  })
  const wss = new WebSocketServer({ server: http })
  const push = (socket: WebSocket, op: number, d: unknown, t: string | null = null) => {
    if (op === 0) sequence += 1
    socket.send(JSON.stringify({ op, d, s: op === 0 ? sequence : null, t }))
  }
  const guild = (id: string) => ({ id, name: `Server ${id}`, unavailable: false })
  wss.on('connection', (socket, request) => {
    sockets.add(socket)
    state.connections.push(request.url ?? '')
    socket.on('close', (code) => { sockets.delete(socket); state.closes.push(code) })
    socket.on('message', (raw) => {
      const frame: Frame = JSON.parse(String(raw))
      frames.push(frame)
      if (frame.op === 1 && state.acks) push(socket, 11, null)
      if (frame.op === 2) {
        if (state.closeIdentify) return socket.close(state.closeIdentify)
        push(socket, 0, { v: 10, user: { id: BOT, username: 'antumi', bot: true }, session_id: `S${frames.length}`, resume_gateway_url: `ws://127.0.0.1:${port()}/resume`, guilds: state.guilds.map((id) => ({ id, unavailable: true })) }, 'READY')
        for (const id of state.guilds) push(socket, 0, guild(id), 'GUILD_CREATE')
      }
      if (frame.op === 6 && state.resumable) push(socket, 0, {}, 'RESUMED')
      else if (frame.op === 6) push(socket, 9, false)
    })
    push(socket, 10, { heartbeat_interval: state.beat })
  })
  const port = () => {
    const address = http.address()
    return address && typeof address === 'object' ? address.port : 0
  }
  const origin = () => `http://127.0.0.1:${port()}`
  const all = (op: number, d: unknown, t: string | null = null) => { for (const socket of sockets) push(socket, op, d, t) }
  let messages = 100
  return {
    calls, frames, posted, state, upsets, origin, all, guild,
    listen: () => new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve)),
    close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.terminate(); wss.close(); http.closeAllConnections(); http.close(() => resolve()) }),
    api: () => `${origin()}/api`,
    connected: () => sockets.size,
    drop: () => { for (const socket of sockets) socket.terminate() },
    identifies: () => frames.filter((each) => each.op === 2),
    resumes: () => frames.filter((each) => each.op === 6),
    // A message as the gateway sends it; its fields given take the place of a plain mention's.
    say(fields: Record<string, unknown> = {}): string {
      messages += 1
      const id = String(messages)
      all(0, {
        id, channel_id: CHANNEL, guild_id: GUILD, channel_type: 0, type: 0, author: { id: '11', username: 'mia' }, content: `<@${BOT}> hi`,
        mentions: [{ id: BOT, username: 'antumi', bot: true }], mention_roles: [], mention_everyone: false, attachments: [], ...fields
      }, 'MESSAGE_CREATE')
      return id
    },
    direct(content: string, user = '11'): string {
      return this.say({ channel_id: '41', guild_id: undefined, channel_type: 1, author: { id: user, username: 'mia' }, content, mentions: [] })
    },
    called: (method: string, at: RegExp) => calls.filter((each) => each.method === method && at.test(each.path))
  }
}

describe('a question from Discord to an agent and back', { timeout: 20_000 }, () => {
  let root: string
  let repo: string
  let discord: ReturnType<typeof fakeDiscord>
  let tasks: TaskStore
  let conversationStore: ConversationStore
  let projects: ProjectRegistry
  let store: ChannelStore
  let daemon: ReturnType<typeof fakeChatDaemon>
  let channels: ChannelService
  let channel: Channel
  let relaunch: () => void

  const profile = AgentProfile.parse({ id: '11111111-1111-4111-8111-111111111111', name: 'Helper', instructions: 'Be brief.', agent: 'claude', audience: 'channels', archivedAt: null, createdAt: 1, updatedAt: 1 })
  const save = (fields: Record<string, unknown> = {}) => channels.save({ profileId: profile.id, platform: 'discord', projectPaths: [repo], allowedUsers: ['11'], allowedPlaces: [CHANNEL], allowDirect: true, credentials: { botToken: TOKEN, guildId: GUILD }, ...fields })
  const now = () => channels.list()[0]
  const when = (holds: () => boolean, timeoutMs = 15_000) => until(() => (holds() ? true : undefined), timeoutMs)
  const quiet = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
  const outcomes = () => store.outcomes(channel.id)

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'antumi-channel-discord-')))
    repo = path.join(root, 'app')
    mkdirSync(repo)
    writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1\n')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    discord = fakeDiscord()
    await discord.listen()
    const database = path.join(root, 'antumi.db')
    tasks = new TaskStore(database)
    conversationStore = new ConversationStore(database)
    projects = new ProjectRegistry(database)
    projects.remember([repo])
    store = new ChannelStore(database)
    const credentials = new CredentialStore(path.join(root, 'credentials.json'))
    await credentials.load()
    daemon = fakeChatDaemon()
    mkdirSync(path.join(root, 'attachments'), { recursive: true })
    const attachments = new AttachmentStore(path.join(root, 'attachments'))
    const conversations: ConversationService = new ConversationService(conversationStore, daemon, path.join(root, 'sessions'), (change) => {
      if (change.type === 'changed' && change.conversation.channel && change.conversation.sessionId === null) channels.conversationEnded(change.conversation.id)
      if (change.type === 'chatItems') channels.conversationItems(change.conversationId, change.items)
    }, projects, attachments, null)
    conversations.setChannelTools({ mcp: (id) => ({ command: 'node', args: ['mcp.mjs', '--conversation', id, '--tool-set', 'channel'] }), tools: () => ['project_read'] })
    daemon.deliver = (delivered) => {
      if (delivered.event === 'data') conversations.handleData(delivered)
      else if (delivered.event === 'exit') conversations.handleExit(delivered.sessionId, delivered.exitCode)
      else conversations.handleStderr(delivered.sessionId, delivered.data)
    }
    channels = new ChannelService(store, {
      conversations, credentials,
      profile: () => profile, recentProjects: () => projects.recent(), isRepo: async () => true,
      keepImage: (bytes) => attachments.put(bytes), changed: () => {},
      launch: (onMessage) => {
        const start = () => new ChannelGateway(onMessage, { ...CONNECTORS, discord: (each, emit) => discordConnector(each, emit, { api: discord.api(), fileOrigins: [discord.origin()], retryMs: [30] }) })
        let gateway = start()
        let listed: CoreToChannelGateway | null = null
        // A gateway that knows nothing of before, as after a restart.
        relaunch = () => {
          gateway.stop()
          gateway = start()
            if (listed) gateway.handle(listed)
        }
        return {
          send: (message) => {
            const parsed = CoreToChannelGateway.parse(structuredClone(message))
            if (parsed.type === 'channels') listed = parsed
            gateway.handle(parsed)
          },
          stop: () => gateway.stop()
        }
      }
    })
    channels.start()
    channel = await save()
    await when(() => now()?.state === 'connected')
  })

  afterEach(async () => {
    // A question still being handed to its agent would find the stores closed.
    await when(() => channels['starting'].size === 0)
    channels.stop()
    await discord.close()
    store.close()
    projects.close()
    conversationStore.close()
    tasks.close()
    rmSync(root, { recursive: true, force: true })
  })

  describe('the connection', () => {
    it('says hello with no privileged intent, learns the server and keeps the heartbeat', async () => {
      expect(now()).toMatchObject({ state: 'connected', tenant: GUILD, tenantName: 'Server 1', botUserId: BOT, error: null })
      expect(discord.state.connections).toEqual(['/gateway?v=10&encoding=json'])
      expect(discord.identifies()).toEqual([{ op: 2, d: expect.objectContaining({ token: TOKEN, intents: 4609 }) }])
      await when(() => discord.frames.filter((each) => each.op === 1).length >= 3)
      expect(discord.frames.filter((each) => each.op === 1).at(-1)?.d).toBe(2)
      expect(discord.connected()).toBe(1)
    })

    it('resumes where it was after the socket drops, and takes what was said meanwhile once', async () => {
      const before = discord.say()
      await when(() => discord.posted.length === 1)
      discord.drop()
      await when(() => discord.resumes().length === 1 && now()?.state === 'connected')
      expect(discord.resumes()[0]?.d).toMatchObject({ token: TOKEN, session_id: expect.stringMatching(/^S/), seq: 3 })
      expect(discord.state.connections.at(-1)).toBe('/resume?v=10&encoding=json')
      discord.say({ id: before })
      discord.say({ id: '777', content: `<@${BOT}> missed` })
      await when(() => discord.posted.length === 2, 5000)
      expect(discord.identifies()).toHaveLength(1)
      expect(outcomes()).toEqual(['accepted', 'accepted'])
    }, 10_000)

    it('drops a connection that stops answering its heartbeat, without giving its session up', async () => {
      discord.state.acks = false
      await when(() => discord.resumes().length >= 1)
      expect(discord.state.closes[0]).toBe(1006)
      discord.state.acks = true
      await when(() => now()?.state === 'connected')
    })

    it('resumes when asked to reconnect, and begins again when its session is gone', async () => {
      discord.all(7, null)
      await when(() => discord.resumes().length === 1 && now()?.state === 'connected')
      expect(discord.state.closes).toEqual([4000])
      discord.state.resumable = false
      discord.all(7, null)
      await when(() => discord.identifies().length === 2 && now()?.state === 'connected')
      expect(discord.state.connections.at(-1)).toBe('/gateway?v=10&encoding=json')
    })

    it.each([[4004, 'discord-invalid-token'], [4013, 'discord-intents'], [4014, 'discord-intents'], [4011, 'discord-too-many-servers']])('stops at close code %i and says why', async (code, error) => {
      discord.state.closeIdentify = code
      discord.state.resumable = false
      discord.drop()
      await when(() => now()?.state === 'failed')
      expect(now()?.error).toBe(error)
      const tries = discord.state.connections.length
      await quiet()
      expect(discord.state.connections).toHaveLength(tries)
    })

    it('does not keep trying a token Discord refuses', async () => {
      await save({ id: channel.id, credentials: { botToken: 'wrong', guildId: GUILD } })
      await when(() => now()?.state === 'failed')
      expect(now()).toMatchObject({ error: 'discord-invalid-token', tenant: null })
      await quiet()
      expect(discord.calls.filter((each) => each.authorization === 'Bot wrong')).toHaveLength(1)
    })

    it('begins no session when few are left for the day, as Discord would reset the token', async () => {
      discord.state.starts = 3
      discord.state.resumable = false
      discord.drop()
      await when(() => discord.called('GET', /^\/gateway\/bot$/).length === 2)
      await quiet(100)
      expect(discord.identifies()).toHaveLength(1)
      discord.state.starts = 1000
      await when(() => now()?.state === 'connected')
    })

    it('says when the bot is not in the server, and connects once it is added', async () => {
      await save({ id: channel.id, credentials: { botToken: TOKEN, guildId: '2' } })
      await when(() => now()?.state === 'failed')
      expect(now()?.error).toBe('discord-not-in-server')
      discord.say()
      await when(() => outcomes().length === 1)
      expect(outcomes()).toEqual(['dropped:tenant'])
      discord.all(0, discord.guild('2'), 'GUILD_CREATE')
      await when(() => now()?.state === 'connected')
      expect(now()).toMatchObject({ tenant: '2', tenantName: 'Server 2' })
      discord.all(0, { id: '2' }, 'GUILD_DELETE')
      await when(() => now()?.state === 'failed')
    })

    it('refuses the same bot for a second connection', async () => {
      await expect(save()).rejects.toMatchObject({ reason: 'channel-discord-duplicate' })
      await expect(save({ id: channel.id })).resolves.toMatchObject({ id: channel.id })
    })
  })

  describe('who is answered, and where', () => {
    it('starts a thread from a mention in a channel, and answers in it', async () => {
      const id = discord.say({ content: `<@${BOT}> where is <@12> & that?`, mentions: [{ id: BOT }, { id: '12', username: 'bo', global_name: 'Bo' }] })
      await when(() => discord.called('DELETE', /reactions/).length === 1)
      expect(discord.called('POST', /threads$/)).toEqual([expect.objectContaining({ path: `/channels/${CHANNEL}/messages/${id}/threads`, body: { name: 'where is @Bo & that?', auto_archive_duration: 1440 } })])
      expect(discord.posted).toEqual([{ channel: id, body: { content: 'echo: where is @Bo & that?', allowed_mentions: { parse: [] }, flags: 4, nonce: expect.stringMatching(/^[\w-]{22}$/), enforce_nonce: true } }])
      expect(discord.calls.filter((each) => each.path.includes('/reactions/')).map(({ method, path: at }) => `${method} ${decodeURIComponent(at)}`)).toEqual([
        `PUT /channels/${CHANNEL}/messages/${id}/reactions/👀/@me`, `PUT /channels/${CHANNEL}/messages/${id}/reactions/✅/@me`, `DELETE /channels/${CHANNEL}/messages/${id}/reactions/👀/@me`])
      // Asked again in that thread, it is the same conversation.
      discord.say({ channel_id: id, channel_type: 11, content: `<@!${BOT}> and then?` })
      await when(() => discord.posted.length === 2, 5000)
      expect(discord.posted[1]).toMatchObject({ channel: id, body: { content: 'echo: and then?' } })
      const [again, first] = channels.requests(channel.id, null, 5).items
      expect(again?.conversationId).toBe(first?.conversationId)
      expect(discord.called('POST', /threads$/)).toHaveLength(1)
    }, 10_000)

    it('answers in an existing thread under a listed channel, and reacts there', async () => {
      const id = discord.say({ channel_id: THREAD, channel_type: 11 })
      await when(() => discord.called('DELETE', /reactions/).length === 1)
      expect(discord.posted).toEqual([expect.objectContaining({ channel: THREAD })])
      expect(discord.called('POST', /threads$/)).toEqual([])
      expect(discord.called('PUT', /reactions/)[0]?.path).toContain(`/channels/${THREAD}/messages/${id}/`)
      expect(channels.requests(channel.id, null, 1).items[0]).toMatchObject({ asker: '11', place: CHANNEL, text: 'hi', state: 'answered' })
    })

    it('answers beside the message where it may not start a thread', async () => {
      discord.upsets.push({ path: /threads$/, status: 403, body: { code: 50013 } })
      const id = discord.say()
      await when(() => discord.posted.length === 1)
      expect(discord.posted[0]).toMatchObject({ channel: CHANNEL, body: { message_reference: { message_id: id, fail_if_not_exists: true } } })
    })

    it('finds the thread again after the gateway restarts', async () => {
      const held: (() => void)[] = []
      const reply = daemon.reply
      daemon.reply = (...args) => { held.push(() => reply(...args)) }
      discord.say()
      discord.say({ channel_id: THREAD, channel_type: 11, author: { id: '11' } })
      await when(() => held.length === 2)
      relaunch()
      await when(() => discord.identifies().length === 2 && now()?.state === 'connected')
      for (const answer of held) answer()
      await when(() => discord.posted.length === 2, 5000)
      expect(discord.posted.map((each) => each.channel).sort()).toEqual(['101', THREAD])
      expect(discord.called('POST', /threads$/)).toHaveLength(1)
    }, 10_000)

    it('answers nobody and nowhere that is not listed', async () => {
      const before = daemon.spawns.length
      discord.say({ author: { id: '12', username: 'bo' } })
      discord.say({ channel_id: '22' })
      discord.say({ channel_id: '32', channel_type: 11 })
      await when(() => outcomes().length === 3)
      expect(outcomes()).toEqual(['refused:acl', 'refused:acl', 'refused:acl'])
      expect(daemon.spawns).toHaveLength(before)
    })

    it('refuses in English, or in Chinese one who writes it', async () => {
      const said = () => discord.posted.map(({ body }) => String(body.content))
      discord.say({ author: { id: '12', username: 'bo' } })
      await when(() => said().length === 1)
      expect(said()[0]).toContain(`You don't have access to ask me questions. To get it, send your ID \`12\` and this channel's ID \`${CHANNEL}\` to my owner.`)
      discord.say({ author: { id: '13', username: 'li' }, content: `<@${BOT}> 登录在哪` })
      await when(() => said().length === 2)
      expect(said()[1]).toContain('你没有向我提问的权限')
      discord.say({ content: `<@${BOT}>` })
      await when(() => said().length === 3)
      expect(said()[2]).toContain("I didn't get a question.")
    })

    it('drops what is said in another server without a word or a question about it', async () => {
      discord.say({ guild_id: '2', channel_id: CHANNEL })
      discord.say({ guild_id: '2', channel_id: '99', channel_type: 11 })
      await when(() => outcomes().length === 2)
      await quiet()
      expect(outcomes()).toEqual(['dropped:tenant', 'dropped:tenant'])
      expect(discord.posted).toEqual([])
      expect(discord.called('GET', /^\/channels/)).toEqual([])
    })

    it('takes a direct message of a member of the server, and of nobody else', async () => {
      discord.state.channels.set('41', { type: 1, parent_id: null })
      discord.direct('hello there')
      await when(() => discord.posted.length === 1)
      expect(discord.posted[0]).toMatchObject({ channel: '41', body: { content: 'echo: hello there' } })
      expect(discord.called('POST', /threads$/)).toEqual([])
      discord.direct('let me in', '66')
      await when(() => outcomes().length === 2)
      // Where Discord does not say, the writer is taken for no member.
      discord.upsets.push({ path: /members\/12$/, status: 500 })
      discord.direct('and me', '12')
      await when(() => outcomes().length === 3)
      expect(outcomes()).toEqual(['accepted', 'dropped:tenant', 'dropped:tenant'])
      expect(discord.posted).toHaveLength(1)
    })

    it('takes only a mention of the bot itself for a question, by a person', async () => {
      const nobody = { mentions: [] }
      discord.say({ ...nobody, content: '@everyone look', mention_everyone: true })
      discord.say({ ...nobody, content: '<@&77> look', mention_roles: ['77'] })
      // A reply to the bot mentions it without its writer having typed so.
      discord.say({ type: 19, content: 'thanks' })
      discord.say({ type: 7, content: '' })
      discord.say({ author: { id: BOT, bot: true } })
      discord.say({ author: { id: '55', bot: true } })
      discord.say({ author: { id: '56' }, webhook_id: '56' })
      const asked = discord.say({ type: 19, content: `<@${BOT}> real` })
      await when(() => discord.posted.length === 1)
      expect(discord.posted[0]).toMatchObject({ channel: asked, body: { content: 'echo: real' } })
      expect(outcomes()).toEqual(['dropped:ignorable', 'dropped:ignorable', 'accepted'])
    })

    it('answers an event sent twice once', async () => {
      const id = discord.say()
      discord.say({ id })
      await when(() => discord.posted.length === 1)
      await quiet()
      expect(discord.posted).toHaveLength(1)
      expect(outcomes()).toEqual(['accepted'])
    })
  })

  describe('what is posted', () => {
    const answering = (text: string) => {
      const reply = daemon.reply
      daemon.reply = (session) => {
        daemon.emit(session, { type: 'assistant', uuid: 'u1', message: { id: 'm1', content: [{ type: 'text', text }] }, parent_tool_use_id: null })
        daemon.emit(session, { type: 'result', subtype: 'success', is_error: false, result: text, terminal_reason: 'completed', duration_ms: 5 })
        daemon.reply = reply
      }
    }

    it('cuts a long answer within Discord\'s limit, a code block whole in each piece', async () => {
      answering(`Before\n\n\`\`\`\n${'const a = 1\n'.repeat(400)}\`\`\`\nAfter`)
      discord.say()
      await when(() => discord.posted.length === 3, 8000)
      for (const { body } of discord.posted) {
        expect(String(body.content).length).toBeLessThanOrEqual(2000)
        expect((String(body.content).match(/```/g) ?? []).length % 2).toBe(0)
      }
      expect(discord.posted[0]?.body.content).toMatch(/^Before/)
      expect(discord.posted[2]?.body.content).toMatch(/After$/)
    }, 12_000)

    it('says in English that a secret was hidden, and has its agent answer in the asker\'s language', async () => {
      answering('key ghp_abcdefghijklmnopqrstuvwxyz0123')
      discord.say()
      await when(() => discord.posted.length === 2)
      expect(discord.posted.map(({ body }) => String(body.content))).toEqual([expect.stringContaining('key [hidden]'), '(Parts of this answer looked like secrets and were hidden.)'])
      const id = conversationStore.list()[0]?.id ?? ''
      expect(channels.instructions(id)).toBe('工作指令没有指定语言时，用提问人使用的语言回答。')
    })

    it('pings nobody an agent names, only whom core does', async () => {
      answering('@everyone and <@12> and <@&77>')
      discord.say()
      await when(() => discord.posted.length === 1)
      expect(discord.posted[0]?.body).toMatchObject({ content: '@\u200beveryone and <\u200b@12> and <\u200b@&77>', allowed_mentions: { parse: [] } })
      const task = tasks.create('Add export')
      expect(await channels.postReport({ channelId: channel.id, reportId: '55555555-5555-4555-8555-555555555555', place: CHANNEL, thread: THREAD, text: 'Done', mention: '11', task })).toBe(true)
      await when(() => discord.posted.length === 2, 5000)
      expect(discord.posted[1]).toMatchObject({ channel: THREAD, body: { content: '<@11> Done', allowed_mentions: { parse: [], users: ['11'] } } })
    }, 10_000)

    it('posts once though the answer to the first try was lost', async () => {
      discord.upsets.push({ path: /^\/channels\/\d+\/messages$/, cut: 'after' })
      discord.say()
      const tries = () => discord.called('POST', /^\/channels\/\d+\/messages$/)
      await when(() => tries().length === 2 && store.outboxStates().some((row) => row.op === 'post' && row.state === 'sent'), 8000)
      expect(tries()[1]?.body).toEqual(tries()[0]?.body)
      expect(discord.posted).toHaveLength(1)
    }, 12_000)

    it('starts one thread though Discord made it without saying so', async () => {
      discord.upsets.push({ path: /threads$/, cut: 'after' })
      const id = discord.say()
      await when(() => discord.posted.length === 1, 8000)
      expect(discord.posted[0]?.channel).toBe(id)
    }, 12_000)

    it('waits as long as Discord says, and holds everything back for its limit on the whole bot', async () => {
      const at: number[] = []
      discord.upsets.push({ path: /^\/channels\/\d+\/messages$/, status: 429, body: { message: 'limited', retry_after: 1.2, global: true }, headers: { 'retry-after': '2' } })
      discord.say({ channel_id: THREAD, channel_type: 11 })
      await when(() => discord.called('POST', /messages$/).length === 1)
      at.push(Date.now())
      const calls = discord.calls.length
      discord.direct('another')
      await quiet(700)
      // Not even whether the writer of a direct message is a member.
      expect(discord.calls.slice(calls)).toEqual([])
      await when(() => discord.posted.length >= 1, 8000)
      expect(Date.now() - (at[0] ?? 0)).toBeGreaterThanOrEqual(1100)
    }, 12_000)

    it.each([[403, 50013], [404, 10003], [400, 160005]])('gives a post up when Discord refuses it for good (%i, %i)', async (status, code) => {
      discord.upsets.push({ path: new RegExp(`^/channels/${THREAD}/messages$`), status, body: { code } })
      discord.say({ channel_id: THREAD, channel_type: 11 })
      await when(() => channels.requests(channel.id, null, 1).items[0]?.delivery?.state === 'failed')
      expect(channels.requests(channel.id, null, 1).items[0]?.delivery).toMatchObject({ error: 'channel-delivery-refused' })
      expect(discord.posted).toEqual([])
    })
  })

  it('fetches a picture from Discord\'s own host alone, without the token, a redirect or a size past the limit', async () => {
    daemon.reply = () => {}
    const file = (id: string, url: string, type = 'image/png') => ({ id, filename: `${id}.png`, content_type: type, size: 200, url })
    discord.say({
      attachments: [
        file('1', `${discord.origin()}/files/a.png?ex=1`), file('2', `${discord.origin().replace('127.0.0.1', 'localhost')}/files/other.png`),
        file('4', `${discord.origin()}/files/moved.png`), file('5', `${discord.origin()}/files/huge.png`), file('6', `${discord.origin()}/files/a.pdf`, 'application/pdf')
      ]
    })
    await when(() => channels.requests(channel.id, null, 1).items[0]?.state === 'running')
    expect(channels.requests(channel.id, null, 1).items[0]).toMatchObject({ images: 1 })
    expect(discord.state.fileRequests).toEqual(['/files/a.png?ex=1 ', '/files/moved.png ', '/files/huge.png '])
    discord.say({ channel_id: THREAD, channel_type: 11, attachments: [file('3', `${discord.origin()}/files/page.png`)] })
    await when(() => discord.state.fileRequests.length === 4)
    await when(() => channels.requests(channel.id, null, 1).items[0]?.place === CHANNEL && channels.requests(channel.id, null, 5).items.length === 2)
    expect(channels.requests(channel.id, null, 1).items[0]).toMatchObject({ images: 0 })
  })

  it('reads what a person typed out of what Discord sends', () => {
    expect(discordText('<@900> hi <@!12>, <a:wave:123> see\n  <@13>', '900', [{ id: '12', username: 'bo', global_name: 'Bo' }])).toBe('hi @Bo, :wave: see\n  @13')
  })
})
