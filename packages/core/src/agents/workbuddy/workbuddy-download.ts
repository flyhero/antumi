import { UsageFetchError } from '../../usage-source'

// A finished video's bytes (or a picture's), from the address WorkBuddy gave. Only https (the one other address taken is this machine's own, for a test's
// stand-in), never a redirect (it could lead off https), and never more than the limit, whether the server says its size or not.
const MOST_BYTES = 500 * 1024 * 1024

export async function downloadVideo(url: string, most = MOST_BYTES, what = '视频'): Promise<Uint8Array> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1')) throw new UsageFetchError('request-failed', `${what}地址不是 https，已拒绝`)
  let response: Response
  try {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10 * 60_000) })
  } catch (error) {
    throw new UsageFetchError('request-failed', error instanceof Error ? error.message : String(error))
  }
  if (response.status >= 300 && response.status < 400) throw new UsageFetchError('request-failed', `${what}地址要跳转（${response.status}），已拒绝`)
  if (!response.ok) throw new UsageFetchError('request-failed', `${what}下载失败（${response.status}）`)
  const tooBig = () => new UsageFetchError('request-failed', `${what}太大，超过 ${Math.floor(most / 1024 / 1024) || most} ${most >= 1024 * 1024 ? 'MB' : '字节'}，已拒绝`)
  const said = Number(response.headers.get('content-length'))
  if (Number.isFinite(said) && said > most) throw tooBig()
  const reader = response.body?.getReader()
  if (!reader) throw new UsageFetchError('request-failed', `${what}下载没有内容`)
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > most) { await reader.cancel(); throw tooBig() }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength }
  return bytes
}
