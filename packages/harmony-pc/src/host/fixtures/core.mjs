import { appendFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'

// Detached like the real backends, so nothing ends it with the test: the test kills it by the pid it
// records, and it ends itself in any case once no test could still be using it.
appendFileSync(process.env.STUB_PIDS, `${process.pid}\n`)
setTimeout(() => process.exit(0), 120_000)

const server = http.createServer((_request, response) => {
  response.writeHead(404)
  response.end()
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  // Logged before the endpoint file exists, so once the file is readable this line is too.
  appendFileSync(process.env.STUB_SPAWN_LOG, 'core\n')
  writeFileSync(
    process.env.STUB_CORE_FILE,
    JSON.stringify({
      port: address.port,
      token: 'stub',
      pid: process.pid,
      protocolVersion: Number(process.env.STUB_PROTOCOL_VERSION),
      version: process.env.STUB_VERSION
    })
  )
})
