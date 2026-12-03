import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { downloadVideo } from './workbuddy-download'

let server: Server | null = null
async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler)
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
afterEach(async () => { await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())); server = null })

describe('downloading a finished video', () => {
  it('gives the bytes of a video served over https, or from this machine’s own stand-in', async () => {
    const origin = await serve((_request, response) => { response.writeHead(200, { 'Content-Type': 'video/mp4' }).end(Buffer.from([1, 2, 3, 4])) })
    expect(Array.from(await downloadVideo(`${origin}/v.mp4`))).toEqual([1, 2, 3, 4])
  })

  it('refuses an address that is not https, and one that gives an error', async () => {
    await expect(downloadVideo('http://evil.example/v.mp4')).rejects.toThrow(/https/)
    await expect(downloadVideo('file:///etc/passwd')).rejects.toThrow(/https/)
    await expect(downloadVideo('not a url')).rejects.toThrow()
    const origin = await serve((_request, response) => { response.writeHead(500).end('no') })
    await expect(downloadVideo(`${origin}/v.mp4`)).rejects.toThrow(/500/)
  })

  it('refuses a video past the size limit, by what it says and by what it sends', async () => {
    const said = await serve((_request, response) => { response.writeHead(200, { 'Content-Length': String(600 * 1024 * 1024) }).end('x') })
    await expect(downloadVideo(`${said}/v.mp4`, 1024)).rejects.toThrow(/大/)
    await server!.close()
    const sent = await serve((_request, response) => { response.writeHead(200, { 'Transfer-Encoding': 'chunked' }); response.write(Buffer.alloc(800)); response.end(Buffer.alloc(800)) })
    await expect(downloadVideo(`${sent}/v.mp4`, 1024)).rejects.toThrow(/大/)
  })

  it('does not follow a redirect to another address, which could lead off https', async () => {
    const origin = await serve((_request, response) => { response.writeHead(302, { Location: 'http://evil.example/v.mp4' }).end() })
    await expect(downloadVideo(`${origin}/v.mp4`)).rejects.toThrow(/跳转/)
  })
})
