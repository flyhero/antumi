import { WebSocket } from 'ws'
import { z } from 'zod'
import { ATTACHMENT_CHUNK_BYTES, MAX_ATTACHMENT_BYTES } from '@antumi/protocol'
import { deliveryFailed, httpRefused, type ChannelConnector, type ConnectorEmit, type Delivered } from './channel-connector'
import type { ChannelDelivery, ChannelEventImage, GatewayChannel } from './channel-gateway-ipc'

// Discord over its Gateway: the connection is opened from here, as Slack's is, and spoken directly
// (JSON over a WebSocket, answers over REST v10). To core a server is the tenant and a channel the
// place; a thread, a channel of its own in Discord, is a thread of its parent (docs/CHANNELS.md).

export type DiscordOptions = {
  api?: string
  // Where a picture may be fetched from, over https alone unless a test says otherwise.
  fileOrigins?: readonly string[]
  retryMs?: readonly number[]
}

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000]
const FETCH_TIMEOUT_MS = 30_000
const CALL_TIMEOUT_MS = 15_000
const HELLO_TIMEOUT_MS = 20_000
// A session is kept a few minutes for its bot to come back to; past these tries another is begun.
const RESUME_TRIES = 5
// Discord resets the token of a bot that begins more sessions in a day than it may, so the last few are not used.
const STARTS_KEPT = 5
// A wait this short is waited out on the spot, for what core does not send again.
const SHORT_WAIT_MS = 5_000
const MEMBER_KEPT_MS = 5 * 60_000
const KNOWN = 500
// Guilds, messages in them and direct ones. No privileged intent: a message that mentions the bot,
// or is sent to it directly, comes with its text without Message Content.
const INTENTS = 1 << 0 | 1 << 9 | 1 << 12
const SUPPRESS_EMBEDS = 1 << 2
const MESSAGE_TYPES = new Set([0, 19])
const THREAD_TYPES = new Set([10, 11, 12])
const FATAL_CLOSES = new Map([
  [4004, 'discord-invalid-token'], [4010, 'the gateway refused this version of Antumi'], [4011, 'discord-too-many-servers'],
  [4012, 'the gateway refused this version of Antumi'], [4013, 'discord-intents'], [4014, 'discord-intents']
])
// The session is over: resuming it would only be refused.
const SESSION_LOST = new Set([4003, 4007, 4009])
const UNKNOWN_CHANNEL = 10003
const UNKNOWN_MESSAGE = 10008
const THREAD_EXISTS = 160004
// Refusals that pass: slow mode, and the write limits of a channel, a server and a resource.
const PASSING = new Set([20016, 20028, 20029, 40062])
const EMOJI: Record<string, string> = { eyes: '👀', done: '✅', failed: '❌' }
// A sender of a direct message who is not in the connection's server: core turns them away as it
// does anyone of another workspace.
const OUTSIDE = 'outside'

const Id = z.string().regex(/^\d{1,25}$/)
const Frame = z.object({ op: z.number(), d: z.unknown(), s: z.number().nullish(), t: z.string().nullish() })
const Hello = z.object({ heartbeat_interval: z.number().positive() })
const Ready = z.object({ session_id: z.string(), resume_gateway_url: z.string(), user: z.object({ id: Id }), guilds: z.array(z.object({ id: Id })) })
const Guild = z.object({ id: Id, name: z.string().optional(), unavailable: z.boolean().optional() })
const User = z.object({ id: Id, username: z.string().optional(), global_name: z.string().nullish(), bot: z.boolean().optional() })
const Attachment = z.object({ id: Id, filename: z.string().optional(), content_type: z.string().nullish(), size: z.number().int().nonnegative().optional(), url: z.string() })
const Message = z.object({
  id: Id, channel_id: Id, guild_id: Id.optional(), channel_type: z.number().optional(), type: z.number(), author: User,
  webhook_id: z.string().optional(), content: z.string(), mentions: z.array(User), attachments: z.array(Attachment)
})
type Message = z.infer<typeof Message>

const GatewayBot = z.object({ url: z.string(), session_start_limit: z.object({ remaining: z.number(), reset_after: z.number() }) })
const Failure = z.object({ code: z.number().optional(), retry_after: z.number().optional(), global: z.boolean().optional() })
const Made = z.object({ id: Id })
const Place = z.object({ type: z.number(), parent_id: Id.nullish() })

type Answer = { status: number; body: unknown; code: number | null; retryAfterMs: number | null }

// What a person typed, out of what Discord sends: the mention of the bot, which only called it,
// taken out, other people by their names and its own marks written plainly.
export function discordText(text: string, botUserId: string | null, people: readonly z.infer<typeof User>[] = []): string {
  const names = new Map(people.map((each) => [each.id, each.global_name || each.username || each.id]))
  return text
    .replace(/<@!?(\d+)>/g, (_all, id: string) => (id === botUserId ? '' : `@${names.get(id) ?? id}`))
    .replace(/<a?(:\w+:)\d+>/g, '$1')
    .trim()
}

const name = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return (line.length > 80 ? `${line.slice(0, 79).replace(/[\uD800-\uDBFF]$/, '')}…` : line) || 'Antumi'
}

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref() })

export function discordConnector(channel: GatewayChannel, emit: ConnectorEmit, options: DiscordOptions = {}): ChannelConnector {
  const api = options.api ?? 'https://discord.com/api/v10'
  const fileOrigins = options.fileOrigins ?? ['https://cdn.discordapp.com']
  const retryMs = options.retryMs ?? RETRY_MS
  const { botToken = '', guildId = '' } = channel.credentials
  let stopped = false
  let socket: WebSocket | null = null
  let attempts = 0
  let retry: NodeJS.Timeout | null = null
  let beat: NodeJS.Timeout | null = null
  let session: { id: string; url: string; tries: number } | null = null
  let sequence: number | null = null
  let botUserId: string | null = null
  let serverName: string | null = null
  // Whether the bot is in the connection's server: outside it, there is nothing to answer.
  let inServer = false
  // Discord's limit on everything the bot asks of it: nothing goes out until then.
  let heldUntil = 0
  const files = new Map<string, string>()
  const parents = new Map<string, string>()
  const members = new Map<string, { at: number; tenant: Promise<string> }>()
  // Where a reply under an id goes: a thread is posted to; a message has none yet, and gets one
  // (named by its text); in a channel where none may be made, the reply stays beside the message.
  const places = new Map<string, { kind: 'thread' | 'channel' } | { kind: 'message'; name: string }>()

  const keep = <T>(map: Map<string, T>, key: string, value: T) => {
    map.delete(key)
    map.set(key, value)
    if (map.size > KNOWN) map.delete(map.keys().next().value ?? '')
  }

  // The tenant goes with it from the moment the bot is known, before any message does: core tells
  // another server's messages by it.
  const state = (next: 'connecting' | 'connected' | 'failed', error: string | null = null) =>
    emit({ type: 'state', channelId: channel.id, state: next, error, ...(botUserId ? { tenant: guildId, tenantName: serverName, botUserId } : {}) })

  async function call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: Record<string, unknown>): Promise<Answer> {
    const held = heldUntil - Date.now()
    if (held > 0) return { status: 429, body: null, code: null, retryAfterMs: held }
    const response = await fetch(`${api}${path}`, {
      method,
      // Discord asks every client to name itself so, and may refuse one that does not.
      headers: { Authorization: `Bot ${botToken}`, 'User-Agent': 'DiscordBot (https://github.com/flyhero/antumi, 1)', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
    })
    const parsed: unknown = await response.json().catch(() => null)
    const failure = response.ok ? null : Failure.safeParse(parsed).data
    if (response.status !== 429) return { status: response.status, body: parsed, code: failure?.code ?? null, retryAfterMs: null }
    const retryAfterMs = Math.ceil((failure?.retry_after ?? (Number(response.headers.get('retry-after')) || 1)) * 1000)
    if (failure?.global || response.headers.get('x-ratelimit-global')) heldUntil = Date.now() + retryAfterMs
    return { status: 429, body: null, code: null, retryAfterMs }
  }

  // For what core does not send again: one short wait is waited out.
  async function patiently(...asked: Parameters<typeof call>): Promise<Answer> {
    const first = await call(...asked)
    if (first.retryAfterMs === null || first.retryAfterMs > SHORT_WAIT_MS) return first
    await wait(first.retryAfterMs)
    return call(...asked)
  }

  const ok = (answer: Answer) => answer.status >= 200 && answer.status < 300

  function again(delay = retryMs[Math.min(attempts, retryMs.length - 1)] ?? 30_000): void {
    if (stopped) return
    state('connecting')
    attempts += 1
    retry = setTimeout(() => void connect(), delay)
  }

  async function connect(): Promise<void> {
    if (stopped) return
    if (session && session.tries >= RESUME_TRIES) session = null
    if (session) {
      session.tries += 1
      return listen(session.url)
    }
    try {
      const answer = await call('GET', '/gateway/bot')
      if (stopped) return
      if (answer.status === 401) return state('failed', 'discord-invalid-token')
      if (answer.retryAfterMs !== null) return again(answer.retryAfterMs)
      const gateway = GatewayBot.safeParse(answer.body).data
      if (!ok(answer) || !gateway) return again()
      const { remaining, reset_after: resetAfter } = gateway.session_start_limit
      if (remaining <= STARTS_KEPT) return again(resetAfter)
      listen(gateway.url)
    } catch {
      again()
    }
  }

  function listen(base: string): void {
    let address: URL
    try { address = new URL(base) } catch {
      session = null
      return again()
    }
    address.searchParams.set('v', '10')
    address.searchParams.set('encoding', 'json')
    const ws = new WebSocket(address, { handshakeTimeout: CALL_TIMEOUT_MS })
    socket = ws
    let acked = true
    const greeted = setTimeout(() => ws.terminate(), HELLO_TIMEOUT_MS)
    const send = (op: number, d: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op, d })) }
    const heartbeat = () => {
      // A connection that did not answer the last one is dead, whatever it says of itself. Ended
      // without a close code, so its session can be resumed.
      if (!acked) return ws.terminate()
      acked = false
      send(1, sequence)
    }
    ws.on('message', (raw) => {
      if (socket !== ws) return
      let frame: z.infer<typeof Frame>
      try { frame = Frame.parse(JSON.parse(String(raw))) } catch { return }
      switch (frame.op) {
        case 10: {
          clearTimeout(greeted)
          const hello = Hello.safeParse(frame.d).data
          if (!hello) return ws.terminate()
          const every = hello.heartbeat_interval
          if (beat) clearTimeout(beat)
          beat = setTimeout(() => {
            heartbeat()
            beat = setInterval(heartbeat, every)
          }, every * Math.random())
          if (session) send(6, { token: botToken, session_id: session.id, seq: sequence })
          else send(2, { token: botToken, intents: INTENTS, properties: { os: process.platform, browser: 'antumi', device: 'antumi' } })
          return
        }
        // Asked for one now, beside the regular ones.
        case 1: return send(1, sequence)
        case 11:
          acked = true
          // It has held for a while: the next drop starts the waits over.
          attempts = 0
          return
        case 7: return ws.close(4000)
        case 9:
          if (frame.d !== true) session = null
          return ws.close(4000)
        case 0:
          if (typeof frame.s === 'number') sequence = frame.s
          return dispatch(frame.t ?? '', frame.d)
      }
    })
    ws.on('error', () => {})
    ws.on('close', (code) => {
      clearTimeout(greeted)
      if (socket !== ws) return
      if (beat) clearTimeout(beat)
      beat = null
      socket = null
      if (stopped) return
      const fatal = FATAL_CLOSES.get(code)
      if (fatal) {
        session = null
        return state('failed', fatal)
      }
      if (SESSION_LOST.has(code)) session = null
      again()
    })
  }

  function dispatch(type: string, data: unknown): void {
    switch (type) {
      case 'READY': {
        const ready = Ready.safeParse(data).data
        if (!ready) return
        session = { id: ready.session_id, url: ready.resume_gateway_url, tries: 0 }
        botUserId = ready.user.id
        inServer = ready.guilds.some((guild) => guild.id === guildId)
        // Connected once the server itself comes, which it does after this. Not in it, the bot
        // waits: added later, it hears of it here.
        return inServer ? state('connecting') : state('failed', 'discord-not-in-server')
      }
      case 'RESUMED':
        if (session) session.tries = 0
        return inServer ? state('connected') : state('failed', 'discord-not-in-server')
      case 'GUILD_CREATE':
      case 'GUILD_UPDATE': {
        const guild = Guild.safeParse(data).data
        if (guild?.id !== guildId || guild.unavailable) return
        inServer = true
        serverName = guild.name ?? null
        return state('connected')
      }
      case 'GUILD_DELETE': {
        const guild = Guild.safeParse(data).data
        // An outage says so; anything else is the bot taken out of it.
        if (guild?.id !== guildId || guild.unavailable) return
        inServer = false
        return state('failed', 'discord-not-in-server')
      }
      case 'MESSAGE_CREATE': {
        const message = Message.safeParse(data).data
        if (message) void take(message).catch(() => console.error(`[channel-gateway] a Discord message could not be read for ${channel.id}`))
      }
    }
  }

  // Whose server the writer of a direct message is of. Discord says of none, and anyone who shares
  // any server with the bot can write to it, so it is asked whether they are in this one; where
  // that cannot be known, they are not.
  function tenantOf(user: string): Promise<string> {
    const known = members.get(user)
    if (known && Date.now() - known.at < MEMBER_KEPT_MS) return known.tenant
    const tenant = patiently('GET', `/guilds/${guildId}/members/${user}`).then((answer) => {
      if (!ok(answer) && answer.status !== 404) members.delete(user)
      return ok(answer) ? guildId : OUTSIDE
    }, () => {
      members.delete(user)
      return OUTSIDE
    })
    keep(members, user, { at: Date.now(), tenant })
    return tenant
  }

  // The channel a thread hangs from, which is what core lets in: null for a channel that is none.
  // Where it cannot be told, the thread stands for itself, which is on no list.
  async function parentOf(id: string, type: number | undefined): Promise<string | null> {
    if (type !== undefined && !THREAD_TYPES.has(type)) return null
    const known = parents.get(id)
    if (known) return known
    const answer = await patiently('GET', `/channels/${id}`)
    const place = ok(answer) ? Place.safeParse(answer.body).data : undefined
    if (!place?.parent_id || !THREAD_TYPES.has(place.type)) return null
    keep(parents, id, place.parent_id)
    return place.parent_id
  }

  async function take(message: Message): Promise<void> {
    if (!MESSAGE_TYPES.has(message.type) || message.author.id === botUserId) return
    const direct = message.guild_id === undefined
    // Named itself, in its words: not everyone, a role it has, or only replied to.
    const named = message.mentions.some((each) => each.id === botUserId) && new RegExp(`<@!?${botUserId}>`).test(message.content)
    if (!direct && !named) return
    const ignorable = message.author.bot === true || message.webhook_id !== undefined
    const tenant = message.guild_id ?? (ignorable ? OUTSIDE : await tenantOf(message.author.id))
    // Another server's message is core's to drop, and nothing is asked about where it is.
    const parent = direct || ignorable || tenant !== guildId ? null : await parentOf(message.channel_id, message.channel_type).catch(() => null)
    const text = discordText(message.content, botUserId, message.mentions).slice(0, 40_000)
    if (parent) keep(places, message.channel_id, { kind: 'thread' })
    else if (!direct) keep(places, message.id, { kind: 'message', name: name(text) })
    const images: ChannelEventImage[] = []
    let otherFiles = 0
    for (const file of message.attachments) {
      if (!file.content_type?.startsWith('image/') || images.length === 32) {
        otherFiles += 1
        continue
      }
      images.push({ ref: file.id, name: (file.filename ?? file.id).slice(0, 300), mime: file.content_type.split(';')[0]?.slice(0, 100) ?? null, bytes: file.size ?? 0 })
      keep(files, file.id, file.url)
    }
    emit({
      type: 'event', channelId: channel.id,
      // Nothing is acknowledged to Discord. A message replayed on resuming has the same id.
      eventKey: message.id,
      kind: direct ? 'direct' : 'mention', tenant,
      place: parent ?? message.channel_id, thread: parent ? message.channel_id : null,
      // In a thread, with the thread it is in, which a reaction on it must name.
      messageId: parent ? `${message.channel_id}/${message.id}` : message.id,
      user: message.author.id, ignorable, text, images, otherFiles
    })
  }

  const say = (place: string, job: ChannelDelivery, under: string | null = null) => call('POST', `/channels/${encodeURIComponent(place)}/messages`, {
    content: `${job.mention ? `<@${job.mention}> ` : ''}${job.text ?? ''}`,
    // Nobody is pinged by what an agent wrote: only whom core names.
    allowed_mentions: { parse: [], ...(job.mention ? { users: [job.mention] } : {}) },
    flags: SUPPRESS_EMBEDS,
    // The same row sent again within a few minutes is the same message, not another.
    nonce: Buffer.from(job.outboxId.replaceAll('-', ''), 'hex').toString('base64url'), enforce_nonce: true,
    // The message must be there: a private thread's answer never lands in the channel around it.
    ...(under ? { message_reference: { message_id: under, fail_if_not_exists: true } } : {})
  })

  async function post(job: ChannelDelivery): Promise<Answer> {
    const { place, thread } = job
    if (!thread) return say(place, job)
    let at = places.get(thread)
    if (at?.kind === 'channel') return say(place, job, thread)
    if (at?.kind !== 'message') {
      const answer = await say(thread, job)
      // Not known here (the gateway restarted since) and no thread: a message without one yet.
      if (at || answer.code !== UNKNOWN_CHANNEL) return answer
      at = { kind: 'message', name: name('') }
    }
    const made = await call('POST', `/channels/${encodeURIComponent(place)}/messages/${encodeURIComponent(thread)}/threads`, { name: at.name, auto_archive_duration: 1440 })
    // A thread has the id of the message it was started from.
    if (Made.safeParse(ok(made) ? made.body : null).success || made.code === THREAD_EXISTS) {
      keep(places, thread, { kind: 'thread' })
      keep(parents, thread, place)
      return say(thread, job)
    }
    if (made.retryAfterMs !== null || !httpRefused(made.status) || PASSING.has(made.code ?? 0) || made.code === UNKNOWN_MESSAGE) return made
    // It may not start one here, or the channel takes none.
    keep(places, thread, { kind: 'channel' })
    return say(place, job, thread)
  }

  async function react(job: ChannelDelivery): Promise<Answer> {
    const [message = '', place = job.place] = (job.target ?? '').split('/').reverse()
    const own = (emoji: string) => `/channels/${encodeURIComponent(place)}/messages/${encodeURIComponent(message)}/reactions/${encodeURIComponent(EMOJI[emoji] ?? emoji)}/@me`
    const answer = await patiently('PUT', own(job.emoji ?? ''))
    // Best effort: the new one is on either way.
    if (ok(answer) && job.replaces && job.replaces.emoji !== job.emoji) await patiently('DELETE', own(job.replaces.emoji)).catch(() => {})
    return answer
  }

  async function picture(ref: string): Promise<Buffer> {
    const address = files.get(ref)
    if (!address) throw new Error('file no longer known')
    const url = new URL(address)
    if (!fileOrigins.includes(url.origin)) throw new Error('file is not on the platform')
    // Signed by its address: the bot's token is not sent, and no redirect followed.
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (response.status !== 200) throw new Error(`http ${response.status}`)
    if (!(response.headers.get('content-type') ?? '').startsWith('image/')) throw new Error('not an image')
    if (Number(response.headers.get('content-length') ?? 0) > MAX_ATTACHMENT_BYTES) throw new Error('too large')
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('too large')
    return bytes
  }

  void connect()

  return {
    accepted() {},
    async deliver(job: ChannelDelivery): Promise<Delivered> {
      if (job.op === 'card' || job.op === 'update') return deliveryFailed('permanent', 'channel-delivery-refused')
      try {
        const answer = await (job.op === 'react' ? react(job) : post(job))
        if (ok(answer)) return { ok: true, platformId: Made.safeParse(answer.body).data?.id ?? null, retryAfterMs: null, error: null }
        if (answer.retryAfterMs !== null || PASSING.has(answer.code ?? 0)) return deliveryFailed('retry', 'channel-delivery-rate-limited', answer.retryAfterMs)
        if (httpRefused(answer.status)) return deliveryFailed('permanent', 'channel-delivery-refused')
      } catch { /* No answer: as one that says nothing. */ }
      // Whether it is there is not known, and sending it again puts it there once (enforce_nonce).
      return deliveryFailed('retry', 'channel-delivery-unconfirmed')
    },
    async fetch(requestId, refs) {
      for (const ref of refs) {
        try {
          const bytes = await picture(ref)
          for (let offset = 0; offset < bytes.byteLength || offset === 0; offset += ATTACHMENT_CHUNK_BYTES) {
            const end = offset + ATTACHMENT_CHUNK_BYTES
            emit({ type: 'image', requestId, ref, data: bytes.subarray(offset, end).toString('base64'), done: end >= bytes.byteLength, error: null })
          }
        } catch (error) {
          emit({ type: 'image', requestId, ref, data: '', done: true, error: error instanceof Error ? error.message : 'failed' })
        }
      }
    },
    stop() {
      stopped = true
      if (retry) clearTimeout(retry)
      if (beat) clearTimeout(beat)
      socket?.close(1000)
      socket = null
    }
  }
}
