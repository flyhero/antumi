import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { BRIDGE_DEFAULT_PORT } from './bridge-protocol'
import { BridgeServer, type BridgeRecord } from './bridge-server'

// The bridge as a program of its own, on the user's server: node bridge-server.mjs --port 7830
// --data /var/lib/antumi-bridge. The install script (bridge-install.ts) runs it under systemd.

const EXPIRE_MS = 180 * 86_400_000

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

// Repeatable: --notify-host ntfy.sh --notify-host push.example.com:8443. The operator names every
// destination offline notices may leave through.
function argumentsOf(name: string): string[] {
  const values: string[] = []
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === `--${name}` && process.argv[index + 1]) values.push(process.argv[index + 1]!)
  }
  return values
}

const port = Number(argument('port') ?? BRIDGE_DEFAULT_PORT)
const data = argument('data') ?? process.env.STATE_DIRECTORY ?? path.resolve('antumi-bridge-data')
const file = path.join(data, 'computers.json')
mkdirSync(data, { recursive: true })

let records: Record<string, BridgeRecord> = {}
try {
  const saved: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (saved && typeof saved === 'object') records = Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, BridgeRecord] => isRecord(entry[1])))
} catch {
  // None yet.
}
// A computer not seen for half a year is forgotten; it is taken as new if it comes back.
records = Object.fromEntries(Object.entries(records).filter(([, record]) => Date.now() - record.seenAt < EXPIRE_MS))

function isRecord(value: unknown): value is BridgeRecord {
  return typeof value === 'object' && value !== null && 'hash' in value && typeof value.hash === 'string' && 'seenAt' in value && typeof value.seenAt === 'number'
}

const persist = (next: Record<string, BridgeRecord>) => {
  writeFileSync(`${file}.partial`, JSON.stringify(next), { mode: 0o600 })
  renameSync(`${file}.partial`, file)
}
persist(records)

// Offline notices leave only to what the operator named here; with none, the bridge advertises no
// notice capability and phones keep their own notice.
const notifyHosts = [...argumentsOf('notify-host'), ...(process.env.ANTUMI_BRIDGE_NOTIFY_HOST ?? '').split(',')]
  .map((host) => host.trim())
  .filter(Boolean)
const allowPrivate = process.argv.includes('--notify-allow-private') || process.env.ANTUMI_BRIDGE_NOTIFY_ALLOW_PRIVATE === '1'
// A push address only crosses a verified encrypted control link. A TLS reverse proxy on this same
// host forwards over loopback, which is not encrypted itself, so the operator must say so.
const trustLoopbackProxy = process.argv.includes('--notify-trust-loopback') || process.env.ANTUMI_BRIDGE_TRUST_LOOPBACK === '1'
const notify = notifyHosts.length > 0 ? { hosts: notifyHosts, allowPrivate } : undefined

const server = new BridgeServer({ port, records, persist, trustLoopbackProxy, ...(notify ? { notify } : {}) })
server.start().then((listening) => {
  console.log(`[antumi-bridge] listening on ${listening}`)
  console.log(notify
    ? `[antumi-bridge] offline notices may go to ${notify.hosts.join(', ')} over a verified TLS connection` +
      (trustLoopbackProxy ? ' or a trusted local proxy' : ' (put a TLS proxy in front, or add --notify-trust-loopback)')
    : '[antumi-bridge] offline notices are off (no --notify-host)')
}, (error: unknown) => {
  console.error('[antumi-bridge] could not start:', error)
  process.exit(1)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void server.stop().finally(() => process.exit(0)))
}
