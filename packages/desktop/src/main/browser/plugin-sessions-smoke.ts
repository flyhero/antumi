import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createProxy } from 'node:http'
import { createServer } from 'node:https'
import { connect, type Socket } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, session } from 'electron'
import { connectBrowserHost } from '../../../../core/src/browser-host-client'
import { readBrowserHostEndpoint } from '../../../../core/src/browser-host-file'
import { startBrowserHost } from './browser-host'
import { machinePartition, pluginPartition } from './browser-machine'
import { BrowserPartitions } from './browser-partitions'
import { WindowSlot } from './window-slot'

// What is in a folder, or in the app's own one inside it; nothing for one that is not there.
const namesIn = (folder: string) => [folder, path.join(folder, 'Antumi')].map((each) => {
  try {
    return readdirSync(each).sort()
  } catch {
    return []
  }
})

async function run() {
  const home = process.env.ANTUMI_PLUGIN_SMOKE_HOME
  if (!home) throw new Error('Run with pnpm test:plugin-sessions')
  // Before anything can write: a page Chromium cannot show becomes a download.
  const realDownloads = app.getPath('downloads')
  const before = namesIn(realDownloads)
  for (const [name, folder] of [['home', '.'], ['userData', 'user-data'], ['sessionData', 'user-data'], ['crashDumps', 'crashes'], ['temp', 'temp'], ['downloads', 'downloads']] as const) {
    mkdirSync(path.join(home, folder), { recursive: true })
    app.setPath(name, path.join(home, folder))
  }
  app.setAppLogsPath(path.join(home, 'logs'))
  app.commandLine.appendSwitch('ignore-certificate-errors')
  app.commandLine.appendSwitch('disable-gpu')
  // Another machine's sign-in is refused at an address of this computer, so its fixture goes by a name
  // with one that is not, and through a proxy that leads here; the other name resolves here.
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP forum.example 203.0.113.7, MAP near.example 127.0.0.1')
  await app.whenReady()
  let writes = 0
  let followed = 0
  let fixturePort = 0
  const server = createServer({ key: readFileSync(path.join(home, 'key.pem')), cert: readFileSync(path.join(home, 'cert.pem')) }, (request, response) => {
    console.log(`smoke server: ${request.method} ${request.url}`)
    if (request.url === '/login') {
      response.setHeader('set-cookie', '_t=smoke-fixture; Path=/; Secure; HttpOnly; SameSite=Lax')
      response.setHeader('content-type', 'text/html')
      response.end('<html><head><title>Fixture sign in</title></head><body>Signed in to local fixture</body></html>')
    } else if (request.url === '/redirect') {
      response.writeHead(302, { location: `https://localhost:${fixturePort}/unexpected` }).end()
    } else if (request.url === '/unexpected') {
      followed += 1
      response.end('unexpected')
    } else if (request.url === '/csrf') {
      response.setHeader('set-cookie', '_forum_session=rotated-fixture; Path=/; Secure; HttpOnly; SameSite=Lax')
      response.setHeader('content-type', 'application/json')
      response.end('{"csrf":"fixture-csrf"}')
    } else if (request.url === '/reply' && request.method === 'POST') {
      assert.equal(request.headers['x-csrf-token'], 'fixture-csrf')
      assert.match(request.headers.cookie ?? '', /_t=smoke-fixture/)
      assert.match(request.headers.cookie ?? '', /_forum_session=rotated-fixture/)
      assert.equal(request.headers.origin, origin)
      writes += 1
      response.setHeader('content-type', 'application/json')
      response.end('{"id":1}')
    } else {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ authenticated: /_t=smoke-fixture/.test(request.headers.cookie ?? '') }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No local fixture port')
  fixturePort = address.port
  const origin = `https://127.0.0.1:${address.port}`
  const proxy = createProxy().on('connect', (_request, client: Socket, head) => {
    const upstream = connect(fixturePort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 OK\r\n\r\n')
      upstream.write(head)
      upstream.pipe(client).pipe(upstream)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const proxyAddress = proxy.address()
  if (!proxyAddress || typeof proxyAddress === 'string') throw new Error('No proxy port')
  const hostFile = path.join(home, 'browser-host.json')
  const host = await startBrowserHost(new WindowSlot(), hostFile, await BrowserPartitions.load(path.join(home, 'browser-partitions.json'), 'local'), () => true, async () => false, (en) => en, async () => false)
  await host.connect({ host: 'local', hostId: async () => null, proxy: null, mirror: null })
  const endpoint = await readBrowserHostEndpoint(hostFile)
  if (!endpoint) throw new Error('No browser host endpoint')
  const link = await connectBrowserHost(endpoint)
  const otherMachine = await host.connect({ host: 'ssh:other', hostId: async () => null, proxy: null, mirror: null })
  const elsewhere = await connectBrowserHost({ ...endpoint, ...otherMachine })
  const here = { id: 'forum', origin, loginPath: '/login' }
  const there = { ...here, origin: `https://forum.example:${address.port}` }
  const siteFor = (from: typeof link) => from === link ? here : there
  // Core is asked about a site that is no local one; its user says yes.
  elsewhere.onEvent((event) => { if (event.event === 'hostCheck') void elsewhere.request('host.resolve', { checkId: event.checkId, allow: true }) })
  const key = createHash('sha256').update('plugin-one').digest('hex')
  const other = createHash('sha256').update('plugin-two').digest('hex')
  await session.fromPartition(pluginPartition(key, machinePartition('ssh:other', null))).setProxy({ proxyRules: `https=127.0.0.1:${proxyAddress.port}` })
  const status = (key: string, from = link) => from.request('plugin.session', { key, site: siteFor(from), request: { action: 'status', site: 'forum' } })
  const login = async (key: string, from = link) => {
    const result = await from.request('plugin.session', { key, site: siteFor(from), request: { action: 'open', site: 'forum' } })
    assert.ok(result.tabId)
    const until = Date.now() + 5000
    while (!(await status(key, from)).connected && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal((await status(key, from)).connected, true)
    return result.tabId
  }
  try {
    assert.equal((await status(key)).connected, false)
    await login(key)
    console.log('smoke: signed in, reading local private endpoint')
    const read = await link.request('plugin.session', { key, site: here, request: { action: 'request', site: 'forum', path: '/private' } })
    assert.equal(JSON.parse(read.response?.body ?? '{}').authenticated, true)
    assert.equal((await status(other)).connected, false)
    await assert.rejects(link.request('plugin.session', { key: other, site: here, request: { action: 'request', site: 'forum', path: '/private' } }))
    await link.request('plugin.session', { key, site: here, request: { action: 'request', site: 'forum', path: '/csrf' } })
    const reply = await link.request('plugin.session', { key, site: here, request: { action: 'request', site: 'forum', path: '/reply', method: 'POST', headers: { 'x-csrf-token': 'fixture-csrf' }, body: 'raw=fixture' } })
    console.log('smoke: local write confirmed')
    assert.equal(reply.response?.status, 200)
    assert.equal(writes, 1)
    assert.equal(reply.response?.headers['set-cookie'], undefined)
    const redirect = await link.request('plugin.session', { key, site: here, request: { action: 'request', site: 'forum', path: '/redirect' } })
    assert.equal(redirect.response?.status, 302)
    assert.equal(followed, 0)
    await login(other)
    // The same plugin at the same path on another machine is signed in there on its own.
    assert.equal((await status(key, elsewhere)).connected, false)
    const theirTab = await login(key, elsewhere)
    // A redirect to this computer is stopped in Chromium's own network stack.
    await assert.rejects(elsewhere.request('navigate', { tabId: theirTab, to: { url: `${there.origin}/redirect` } }), { reason: 'plugin-site-denied' })
    assert.equal(followed, 0)
    // So is a name that resolves to it, sent there or framed, before anything connects.
    const near = `https://near.example:${fixturePort}/unexpected`
    await assert.rejects(elsewhere.request('navigate', { tabId: theirTab, to: { url: near } }), { reason: 'plugin-site-denied' })
    const theirPage = host.viewOf(theirTab)?.webContents
    assert.ok(theirPage)
    await theirPage.loadURL(`${there.origin}/login`)
    await theirPage.executeJavaScript(`new Promise((resolve) => { const frame = document.createElement('iframe'); frame.onload = resolve; frame.src = ${JSON.stringify(near)}; document.body.append(frame); setTimeout(resolve, 1000) })`)
    assert.equal(followed, 0)
    console.log('smoke: a name of this computer is refused to another machine\'s plugin')
    // This computer's files, in Chromium itself: another machine's tab gets none, its own opens them.
    writeFileSync(path.join(home, 'note.html'), '<h1>of this computer</h1>')
    const file = pathToFileURL(path.join(home, 'note.html')).href
    const theirs = (await elsewhere.request('tabs.open', {})).tab.id
    for (const url of [file, `view-source:${file}`, 'chrome://version']) await assert.rejects(elsewhere.request('navigate', { tabId: theirs, to: { url } }), { reason: 'browser-web-pages-only' })
    const contents = host.viewOf(theirs)?.webContents
    assert.ok(contents)
    for (const url of [file, `view-source:${file}`, 'devtools://devtools/bundled/inspector.html']) await assert.rejects(contents.loadURL(url), /ERR_BLOCKED_BY_CLIENT/)
    assert.equal((await elsewhere.request('navigate', { tabId: theirs, to: { url: 'data:text/html,fine' } })).outcome, 'done')
    const tools = new Promise<void>((resolve) => contents.once('devtools-opened', () => resolve()))
    contents.openDevTools({ mode: 'detach', activate: false })
    await tools
    assert.match(await contents.devToolsWebContents?.executeJavaScript('location.href'), /^devtools:/)
    contents.closeDevTools()
    assert.match((await link.request('tabs.open', { url: file })).snapshot ?? '', /of this computer/)
    console.log('smoke: files of this computer stay out of another machine\'s tab')
    // One it does not show comes down as a download, which stays in this test's folder.
    await link.request('tabs.open', { url: pathToFileURL(path.join(home, 'cert.pem')).href }).catch(() => {})
    const until = Date.now() + 5000
    const landed = async () => (await link.request('downloads.list', {})).filter(({ state }) => state === 'completed').map(({ path }) => path)
    while (!(await landed()).length && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.deepEqual(await landed(), [path.join(home, 'downloads', 'Antumi', 'cert.pem')])
    await link.request('plugin.session', { key, site: here, request: { action: 'disconnect', site: 'forum' } })
    assert.equal((await status(key)).connected, false)
    assert.equal((await status(other)).connected, true)
    assert.equal((await status(key, elsewhere)).connected, true)
    console.log('Plugin sessions: Chromium cookies, isolated logins, POST, redirect boundary and sign-out passed')
  } finally {
    link.close()
    elsewhere.close()
    await host.shutdown()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    proxy.close()
    assert.deepEqual(namesIn(realDownloads), before, `the downloads folder of this computer changed: ${realDownloads}`)
  }
}

void run().then(() => app.quit(), (error: unknown) => { console.error(error); app.exit(1) })
