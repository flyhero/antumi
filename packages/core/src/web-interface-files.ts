import { createReadStream } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { WebBuild } from '@antumi/protocol'

// The interface a browser is given: the desktop's renderer build, with web.html as its page.

const PAGE = 'web.html'
const BUILD = 'web-build.json'

const TYPES: ReadonlyMap<string, string> = new Map(Object.entries({
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav'
}))
const COMPRESSED = new Set(['.js', '.mjs', '.css', '.json', '.map', '.txt', '.svg', '.ttf', '.wasm'])
// Smaller than this, the headers outweigh what compressing saves.
const COMPRESS_FROM_BYTES = 1024

type Encoding = 'br' | 'gzip'
const compress: Record<Encoding, (body: Buffer) => Promise<Buffer>> = {
  // Quality 5 is close to gzip's time for a fifth less to send; the default 11 takes seconds.
  br: (body) => promisify(brotliCompress)(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } }),
  gzip: (body) => promisify(gzip)(body, { level: 6 })
}

export function acceptedEncoding(header: string | undefined): Encoding | null {
  const accepted = new Set((header ?? '').split(',').flatMap((entry) => {
    const [name = '', ...parameters] = entry.toLowerCase().split(';').map((part) => part.trim())
    return parameters.some((parameter) => /^q=0(?:\.0*)?$/.test(parameter)) ? [] : [name]
  }))
  return accepted.has('br') ? 'br' : accepted.has('gzip') ? 'gzip' : null
}

// Which build a folder holds, or null when it is no interface folder.
export async function readWebBuild(dir: string): Promise<WebBuild | null> {
  try {
    const [page, build] = await Promise.all([stat(path.join(dir, PAGE)), readFile(path.join(dir, BUILD), 'utf8')])
    const parsed = WebBuild.safeParse(JSON.parse(build))
    return page.isFile() && parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// Lists the files under root without following symbolic links: a linked folder could lead outside.
async function listFiles(root: string, dir = root, files = new Map<string, string>()): Promise<Map<string, string>> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) await listFiles(root, file, files)
    else if (entry.isFile() && !entry.name.toLowerCase().endsWith('.html')) {
      files.set(`/${path.relative(root, file).split(path.sep).join('/')}`, file)
    }
  }
  return files
}

type Loaded = {
  root: string
  build: string
  mark: string
  // URL path to file. Only what is listed is ever opened, so no request can name a file outside,
  // and symbolic links are left out.
  files: ReadonlyMap<string, string>
  compressed: Map<string, Promise<Buffer>>
}

export class WebInterfaceFiles {
  private loaded: Loaded | null = null
  private loading: Promise<Loaded> | null = null

  constructor(private readonly dir: string) {}

  // The build served now. Rebuilt in place (from source), the folder is listed again.
  async build(): Promise<string> {
    return (await this.current()).build
  }

  async page(): Promise<Buffer> {
    return await readFile(path.join((await this.current()).root, PAGE))
  }

  async serve(pathname: string, accept: string | undefined, head: boolean, response: ServerResponse): Promise<boolean> {
    const loaded = this.loaded ?? await this.current()
    let name: string
    try {
      name = decodeURIComponent(pathname)
    } catch {
      return false
    }
    const file = loaded.files.get(name)
    if (!file) return false
    const extension = path.extname(file).toLowerCase()
    // Gone when an update or a rebuild took the folder.
    const size = (await stat(file).catch(() => null))?.size
    if (size === undefined) return false
    const compressible = COMPRESSED.has(extension) && size >= COMPRESS_FROM_BYTES
    const encoding = compressible ? acceptedEncoding(accept) : null
    const headers = {
      'content-type': TYPES.get(extension) ?? 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      // Names under /assets carry a hash of what is in them.
      'cache-control': name.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(compressible ? { vary: 'Accept-Encoding' } : {})
    }
    if (encoding) {
      const body = await this.compressedFile(loaded, file, encoding)
      response.writeHead(200, { ...headers, 'content-encoding': encoding, 'content-length': body.length })
      response.end(head ? undefined : body)
      return true
    }
    response.writeHead(200, { ...headers, 'content-length': size })
    if (head) response.end()
    else await pipeline(createReadStream(file), response).catch(() => response.destroy())
    return true
  }

  // At most each listed file once per encoding.
  private compressedFile(loaded: Loaded, file: string, encoding: Encoding): Promise<Buffer> {
    const key = `${encoding}:${file}`
    let body = loaded.compressed.get(key)
    if (!body) {
      body = readFile(file).then(compress[encoding])
      loaded.compressed.set(key, body)
      body.catch(() => loaded.compressed.delete(key))
    }
    return body
  }

  private async current(): Promise<Loaded> {
    const info = await stat(path.join(this.dir, BUILD))
    const mark = `${info.mtimeMs}:${info.size}`
    if (this.loaded?.mark === mark) return this.loaded
    this.loading ??= this.load(mark).finally(() => { this.loading = null })
    return await this.loading
  }

  private async load(mark: string): Promise<Loaded> {
    const root = await realpath(this.dir)
    const build = await readWebBuild(root)
    if (!build) throw new Error('no interface files')
    const files = await listFiles(root)
    this.loaded = { root, build: build.build, mark, files, compressed: new Map() }
    return this.loaded
  }
}
