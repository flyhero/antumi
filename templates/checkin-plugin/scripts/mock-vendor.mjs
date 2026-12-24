// A made-up service with points and a daily check-in, on this computer only. Everything is in
// memory: stop it and it is a new day one. Its tokens are the accounts themselves.
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const TIME_ZONE = 'Asia/Shanghai'
const REWARD = 200

// mode: what the next claim meets. ok; lost: it counts, but the answer never arrives; captcha and
// refused: it does not count.
export function mockVendor({ now = Date.now, mode = 'ok', log = (_line) => {} } = {}) {
  const accounts = new Map([
    ['demo-a', { id: 'acct_7f31', points: 1240, streak: 6, days: new Set() }],
    ['demo-b', { id: 'acct_c052', points: 80, streak: 0, days: new Set() }]
  ])
  const vendor = { mode, posts: 0, day: () => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now()), server: createServer(answer) }

  function answer(request, response) {
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)) }
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost')
    log(`${request.method} ${pathname}`)
    if (request.method === 'POST' && pathname === '/mode') { vendor.mode = searchParams.get('to') ?? 'ok'; return send(200, { mode: vendor.mode }) }
    const account = accounts.get((request.headers.authorization ?? '').replace(/^Bearer /, ''))
    if (!account) return send(401, { error: 'unknown token' })
    const day = vendor.day()
    const state = () => ({ account: account.id, day, points: account.points, checkedIn: account.days.has(day), streak: account.streak })
    if (request.method === 'GET' && pathname === '/me') return send(200, state())
    if (request.method !== 'POST' || pathname !== '/checkin') return send(404, { error: 'not found' })
    vendor.posts += 1
    if (vendor.mode === 'captcha') return send(403, { error: 'captcha' })
    if (vendor.mode === 'refused') return send(422, { error: 'refused' })
    if (account.days.has(day)) return send(409, { error: 'already', ...state() })
    account.days.add(day)
    account.points += REWARD
    account.streak += 1
    if (vendor.mode === 'lost') { request.socket.destroy(); return }
    send(200, { ...state(), reward: REWARD })
  }
  return vendor
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8791)
  mockVendor({ log: (line) => process.stdout.write(`${line}\n`) }).server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`Mock service on http://127.0.0.1:${port}, tokens demo-a and demo-b\n`)
  })
}
