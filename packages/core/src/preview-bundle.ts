import path from 'node:path'
import { PREVIEW_TYPES, previewPolicy } from '@antumi/protocol'

type Attribute = { name: string; value: string; start: number; end: number }
type Tag = { name: string; attributes: Attribute[] }
type Edit = { start: number; end: number; text: string }

// Reads a file the page names, null when it may not have it or it is larger than `limit`.
export type ReadResource = (file: string, limit: number) => Promise<Buffer | null>
export type PreviewBundle = { html: string; omitted: number }

const NAME_END = /[\s/>]/
const SPACE = /\s/
// What these hold is text, not tags.
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

const decode = (value: string) => value.replace(/&(amp|quot|#39|apos|lt|gt);/g, (_, name: string) => ({ amp: '&', quot: '"', '#39': "'", apos: "'", lt: '<', gt: '>' })[name] ?? '')
const encode = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

// Every start tag, and the text of every <style>, in one pass over the page. A page may be
// megabytes and this runs on core's thread, so nothing here goes back over what it has read.
function scan(html: string, tag: (tag: Tag) => void, style: (start: number, end: number) => void): void {
  let at = html.indexOf('<')
  while (at >= 0) {
    if (html.startsWith('<!--', at)) {
      const close = html.indexOf('-->', at + 4)
      if (close < 0) return
      at = html.indexOf('<', close + 3)
      continue
    }
    if (!/[a-z]/i.test(html[at + 1] ?? '')) {
      at = html.indexOf('<', at + 1)
      continue
    }
    let end = at + 1
    while (end < html.length && !NAME_END.test(html[end] ?? '')) end++
    const name = html.slice(at + 1, end).toLowerCase()
    const attributes: Attribute[] = []
    while (end < html.length && html[end] !== '>') {
      if (SPACE.test(html[end] ?? '') || html[end] === '/') { end++; continue }
      const nameStart = end
      while (end < html.length && (end === nameStart || html[end] !== '=') && !NAME_END.test(html[end] ?? '')) end++
      const attribute = html.slice(nameStart, end).toLowerCase()
      while (SPACE.test(html[end] ?? '')) end++
      if (html[end] !== '=') continue
      end++
      while (SPACE.test(html[end] ?? '')) end++
      const start = end
      const quote = html[end]
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, end + 1)
        if (close < 0) return
        end = close + 1
        attributes.push({ name: attribute, value: decode(html.slice(start + 1, close)), start, end })
      } else {
        while (end < html.length && !SPACE.test(html[end] ?? '') && html[end] !== '>') end++
        attributes.push({ name: attribute, value: decode(html.slice(start, end)), start, end })
      }
    }
    if (end >= html.length) return
    tag({ name, attributes })
    if (RAW_TEXT.has(name)) {
      const close = new RegExp(`</${name}`, 'gi')
      close.lastIndex = end + 1
      const found = close.exec(html)
      if (!found) return
      if (name === 'style') style(end + 1, found.index)
      end = found.index
    }
    at = html.indexOf('<', end + 1)
  }
}

// What a tag loads as the page shows. A link to another page is left as it is: the phone follows none.
const SOURCES: Readonly<Record<string, readonly string[]>> = {
  script: ['src'], img: ['src'], source: ['src'], video: ['src', 'poster'], audio: ['src'], image: ['href', 'xlink:href']
}
const CSS_REFERENCE = /\/\*[\s\S]*?(?:\*\/|$)|url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'()]*))\s*\)|@import\s+(?:"([^"\n]*)"|'([^'\n]*)')/gi

class Bundler {
  omitted = 0

  constructor(private readonly readFile: ReadResource, private left: number) {}

  // A file the page names as a data: URL, or null to leave the name as it is.
  private async resource(reference: string, folder: string, within: readonly string[]): Promise<string | null> {
    const name = reference.trim()
    if (!name || name.startsWith('#') || /^(?:data|blob|about|javascript):/i.test(name)) return null
    const found = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(name) ? null : await this.load(name, folder, within)
    if (found === null) this.omitted++
    else this.left -= found.length
    return found
  }

  private async load(name: string, folder: string, within: readonly string[]): Promise<string | null> {
    let file: string
    try {
      file = path.resolve(folder, decodeURIComponent(name.replace(/[?#].*$/s, '')))
    } catch {
      return null
    }
    const type = PREVIEW_TYPES[path.extname(file).toLowerCase()]
    if (!type || within.includes(file) || this.left <= 0) return null
    // Base64 takes four bytes for three.
    let bytes = await this.readFile(file, Math.floor(this.left * 3 / 4))
    if (bytes && type.startsWith('text/css')) bytes = Buffer.from(await this.css(bytes.toString('utf8'), path.dirname(file), [...within, file]))
    if (!bytes) return null
    const url = `data:${type.replace('; ', ';')};base64,${bytes.toString('base64')}`
    return url.length <= this.left ? url : null
  }

  async css(text: string, folder: string, within: readonly string[] = []): Promise<string> {
    const edits: Edit[] = []
    for (const match of text.matchAll(CSS_REFERENCE)) {
      const [whole, double, single, bare, importedDouble, importedSingle] = match
      const imported = importedDouble ?? importedSingle
      const reference = imported ?? double ?? single ?? bare
      if (reference === undefined) continue
      const url = await this.resource(reference, folder, within)
      if (url) edits.push({ start: match.index, end: match.index + whole.length, text: `${imported === undefined ? '' : '@import '}url(${url})` })
    }
    return apply(text, edits)
  }

  private async srcset(value: string, folder: string): Promise<string> {
    const candidates = []
    for (const candidate of value.split(/,(?=\s)|(?<=\s[\d.]+[wx]),/)) {
      const [reference = '', ...descriptor] = candidate.trim().split(/\s+/)
      if (reference) candidates.push([await this.resource(reference, folder, []) ?? reference, ...descriptor].join(' '))
    }
    return candidates.join(', ')
  }

  async html(text: string, folder: string): Promise<string> {
    const tags: Tag[] = []
    const styles: { start: number; end: number }[] = []
    scan(text, (tag) => tags.push(tag), (start, end) => styles.push({ start, end }))
    const edits: Edit[] = []
    // Styles and scripts first: past the size limit a page does better without a picture.
    for (const { start, end } of styles) edits.push({ start, end, text: await this.css(text.slice(start, end), folder) })
    const weight = (tag: Tag) => tag.name === 'link' || tag.name === 'script' ? 0 : 1
    for (const { name, attributes } of tags.sort((a, b) => weight(a) - weight(b))) {
      const linked = name === 'link' ? attributes.find((each) => each.name === 'rel')?.value.toLowerCase().trim().split(/\s+/) ?? [] : []
      const stylesheet = linked.includes('stylesheet')
      // WebKit connects ahead for these whatever the policy, as most pages with a web font ask it to.
      const connects = linked.includes('preconnect') || linked.includes('dns-prefetch')
      for (const { name: attribute, value, start, end } of attributes) {
        let next: string | null = null
        if (connects && !stylesheet && attribute === 'href') next = ''
        else if (attribute === 'style') next = /url\(/i.test(value) ? await this.css(value, folder) : null
        else if (attribute === 'srcset' && (name === 'img' || name === 'source')) next = await this.srcset(value, folder)
        else if (stylesheet ? attribute === 'href' : SOURCES[name]?.includes(attribute)) next = await this.resource(value, folder, [])
        if (next !== null && next !== value) edits.push({ start, end, text: `"${encode(next)}"` })
      }
    }
    return apply(text, edits)
  }
}

function apply(text: string, edits: Edit[]): string {
  const parts: string[] = []
  let at = 0
  for (const { start, end, text: replacement } of edits.sort((a, b) => a.start - b.start)) {
    parts.push(text.slice(at, start), replacement)
    at = end
  }
  return parts.join('') + text.slice(at)
}

const HEAD = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${previewPolicy('data:')}"><meta name="viewport" content="width=device-width,initial-scale=1">`
const PICTURE = [`${HEAD}<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center}img{display:block;width:100%;height:auto}</style></head><body><img alt="" src="`, '"></body></html>'] as const
// The frame is the desktop's: it runs scripts and nothing more. It takes the policy of the document
// around it, whose frame-src keeps it from going anywhere else.
const FRAME = [`${HEAD}<style>:root{color-scheme:light dark}html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;width:100%;height:100%;border:0}</style><script>addEventListener('message',({data})=>{document.querySelector('iframe').style.backgroundColor=data})</script></head><body><iframe sandbox="allow-scripts" srcdoc='`, "'></iframe></body></html>"] as const
// Put before the page, which a srcdoc allows without quirks mode. WebRTC reaches any server a page
// names, and no policy an engine keeps to covers it.
const NO_WEBRTC = '<script>delete window.RTCPeerConnection;delete window.webkitRTCPeerConnection</script>'
// Put after the page. A page that sets no background is drawn on what is behind the frame, dark in a
// dark app, under text it takes to be on white: it tells the document outside which colour its own
// scheme has for that.
//
// Links, once the page's own handlers have passed on them. One out of the page does nothing, rather
// than leaving a blocked page in its place. One within it is followed here: in a srcdoc document
// "#part" is read against the document outside the frame, and would load that, blank, instead.
const PAGE_SCRIPT = `<script>{
const tell=()=>{
const probe=document.documentElement.appendChild(document.createElement('i'))
probe.style.color='Canvas'
parent.postMessage(getComputedStyle(probe).color,'*')
probe.remove()
}
tell()
matchMedia('(prefers-color-scheme: dark)').addEventListener('change',tell)
}
addEventListener('click',(event)=>{
const link=event.target instanceof Element?event.target.closest('a[href],area[href]'):null
const to=(link?.getAttribute('href')??'').trim()
if(!link||event.defaultPrevented||/^javascript:/i.test(to))return
event.preventDefault()
if(!to.startsWith('#'))return
location.hash=to
;(document.getElementById(decodeURIComponent(to.slice(1)))??document.documentElement).scrollIntoView()
})</script>`

// One HTML document holding the page at `entry` and everything it names, for a phone: it has no way
// to fetch a file as the page asks for it. What only a script would load stays out. References go
// in as data: URLs, which keep a script's defer and module and need no escaping. The policy travels
// in the document, as there are no response headers to carry it, and the engine holds the page to
// it: a phone's own hook on navigation may answer too late (react-native-webview then allows it).
export async function bundlePreview(entry: string, bytes: Buffer, read: ReadResource, limit: number): Promise<PreviewBundle> {
  if (/\.svg$/i.test(entry)) return { html: PICTURE.join(`data:image/svg+xml;base64,${bytes.toString('base64')}`), omitted: 0 }
  // Quoted singly: a page has more double quotes to escape.
  const framed = (html: string) => FRAME.join((NO_WEBRTC + html + PAGE_SCRIPT).replaceAll('&', '&amp;').replaceAll("'", '&#39;'))
  const text = bytes.toString('utf8')
  const bundler = new Bundler(read, limit - Buffer.byteLength(framed(text)))
  return { html: framed(await bundler.html(text, path.dirname(entry))), omitted: bundler.omitted }
}
