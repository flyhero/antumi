import { runInNewContext } from 'node:vm'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { bundlePreview } from './preview-bundle'

const LIMIT = 10 * 1024 * 1024
const root = path.resolve('/site')
const data = (type: string, text: string) => `data:${type};base64,${Buffer.from(text).toString('base64')}`
const js = (text: string) => data('text/javascript;charset=utf-8', text)
const css = (text: string) => data('text/css;charset=utf-8', text)

async function bundle(page: string, files: Record<string, string> = {}, limit = LIMIT) {
  const read = async (file: string, most: number) => {
    const text = files[path.relative(root, file).replaceAll('\\', '/')]
    return text === undefined || text.length > most ? null : Buffer.from(text)
  }
  const { html, omitted } = await bundlePreview(path.join(root, 'index.html'), Buffer.from(page), read, limit)
  const framed = /<iframe sandbox="allow-scripts" srcdoc='([^']*)'><\/iframe>/.exec(html)?.[1] ?? ''
  const inner = framed.replaceAll('&#39;', "'").replaceAll('&amp;', '&')
  return { html: inner.replace(/^<script>delete [^<]*<\/script>/, '').replace(/<script>\{\nconst tell=[\s\S]*$/, ''), omitted, whole: html }
}

describe('a page put together for a phone', () => {
  it('holds the files it names, keeping how a script loads', async () => {
    const { html, omitted } = await bundle(
      '<!doctype html><html><head><link rel="stylesheet" href="a.css?v=2"><script defer src=js/app.js></script><script type="module" src="./m.mjs"></script></head><body><IMG SRC=\'my%20pic.png\' alt="a > b"><img srcset="s.png 1x, l.png 2x"></body></html>',
      { 'a.css': 'p{}', 'js/app.js': 'x("</script>")', 'm.mjs': 'y()', 'my pic.png': 'P', 's.png': 'S', 'l.png': 'L' }
    )
    expect(html).toBe(`<!doctype html><html><head><link rel="stylesheet" href="${css('p{}')}"><script defer src="${js('x("</script>")')}"></script><script type="module" src="${js('y()')}"></script></head><body><IMG SRC="${data('image/png', 'P')}" alt="a > b"><img srcset="${data('image/png', 'S')} 1x, ${data('image/png', 'L')} 2x"></body></html>`)
    expect(omitted).toBe(0)
  })

  it('follows styles into their own files, from where each one is', async () => {
    const { html, omitted } = await bundle(
      '<style>@import "css/base.css"; .a{background:url( "i.png" )} /* url(no.png) */</style><p style="background:url(&quot;i.png&quot;)">',
      { 'css/base.css': '@font-face{src:url(../f.woff2)}', 'f.woff2': 'F', 'i.png': 'I' }
    )
    const base = css(`@font-face{src:url(${data('font/woff2', 'F')})}`)
    expect(html).toBe(`<style>@import url(${base}); .a{background:url(${data('image/png', 'I')})} /* url(no.png) */</style><p style="background:url(${data('image/png', 'I')})">`)
    expect(omitted).toBe(0)
  })

  it('counts what it leaves out and never follows a style back into itself', async () => {
    const page = '<link rel=stylesheet href=loop.css><script src="https://cdn.example/x.js"></script><img src="//cdn.example/a.png"><img src=gone.png><img src="data:image/png;base64,AA"><a href="other.html">o</a><video src=v.mp4></video>'
    const { html, omitted } = await bundle(page, { 'loop.css': '@import "loop.css";' })
    expect(html).toContain('src="https://cdn.example/x.js"')
    expect(html).toContain('<a href="other.html">')
    expect(omitted).toBe(5)
  })

  it('leaves text alone where it only looks like a tag', async () => {
    const page = '<!-- <img src=i.png> --><script>const a = "<img src=i.png>"</script><textarea><img src=i.png></textarea>1 < 2'
    expect(await bundle(page, { 'i.png': 'I' })).toMatchObject({ html: page, omitted: 0 })
  })

  it('drops a picture before a style past the size limit', async () => {
    const { html, omitted } = await bundle('<img src=i.png><link rel=stylesheet href=a.css>', { 'i.png': 'I'.repeat(1200), 'a.css': 'p{}'.repeat(200) }, 3000)
    expect(html).toContain('<img src=i.png>')
    expect(html).toContain('data:text/css')
    expect(omitted).toBe(1)
  })

  it('keeps the page in a frame that cannot leave, whatever quotes it holds', async () => {
    const page = `<p title='a' data-b="&quot;">it's</p></iframe>`
    const { html, whole } = await bundle(page)
    expect(html).toBe(page)
    expect(whole.match(/<iframe/g)).toHaveLength(1)
    expect(whole).toMatch(/<meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*connect-src 'none'; frame-src 'none'/)
  })

  it('takes WebRTC away before anything in the page runs', async () => {
    const { whole } = await bundle('<!doctype html><script>x()</script>')
    expect(whole).toContain("srcdoc='<script>delete window.RTCPeerConnection;delete window.webkitRTCPeerConnection</script><!doctype html>")
  })

  it('connects nowhere ahead of a web font', async () => {
    const { html, omitted } = await bundle('<link rel="preconnect" href="https://f.example" crossorigin><link rel=dns-prefetch href=//f.example>')
    expect(html).toBe('<link rel="preconnect" href="" crossorigin><link rel=dns-prefetch href="">')
    expect(omitted).toBe(0)
  })

  it('shows an SVG as a picture, so nothing in it runs', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>'
    const { html } = await bundlePreview('/site/a.svg', Buffer.from(svg), async () => null, LIMIT)
    expect(html).toContain(`src="${data('image/svg+xml', svg)}"`)
    expect(html).toContain('Content-Security-Policy')
    expect(html).not.toContain('x()')
  })

  it('reads a large or broken page in one pass', async () => {
    const size = 4 * 1024 * 1024
    for (const page of [
      '<a '.repeat(size / 3), '<script>'.repeat(size / 8), '<!--'.repeat(size / 4), '<a b="'.repeat(size / 6), '<style>/*'.repeat(size / 9),
      `<img src="data:image/png;base64,${'A'.repeat(size)}">`, `<style>a{background:url(data:image/png;base64,${'A'.repeat(size)})}</style>`
    ]) {
      const started = performance.now()
      await bundle(page)
      expect(performance.now() - started, page.slice(0, 12)).toBeLessThan(1500)
    }
  })
})

describe('the script after a framed page', () => {
  const told: string[] = []
  async function click(href: string | null, { handled = false, known = true } = {}) {
    const { html } = await bundlePreview('/site/a.html', Buffer.from('<p>'), async () => null, LIMIT)
    const script = /<script>(\{\nconst tell=[\s\S]*)<\/script>/.exec(html)?.[1]?.replaceAll('&#39;', "'").replaceAll('&amp;', '&') ?? ''
    class Element { closest() { return href === null ? null : { getAttribute: () => href } } }
    const seen = { prevented: false, hash: '', scrolled: '' }
    const probe = { style: { color: '' }, remove: () => {} }
    let listener: (event: object) => void = () => {}
    runInNewContext(script, {
      Element,
      parent: { postMessage: (colour: string) => { told.push(colour) } },
      getComputedStyle: () => ({ color: probe.style.color }),
      matchMedia: () => ({ addEventListener: (_name: string, changed: () => void) => { changed() } }),
      addEventListener: (_name: string, added: typeof listener) => { listener = added },
      location: { set hash(to: string) { seen.hash = to } },
      document: {
        getElementById: (id: string) => known ? { scrollIntoView: () => { seen.scrolled = id } } : null,
        createElement: () => probe,
        documentElement: { appendChild: () => probe, scrollIntoView: () => { seen.scrolled = 'top' } }
      }
    })
    listener({ target: new Element(), defaultPrevented: handled, preventDefault: () => { seen.prevented = true } })
    return seen
  }

  it('tells the colour to put behind the page, again when the scheme changes', async () => {
    told.length = 0
    await click(null)
    expect(told).toEqual(['Canvas', 'Canvas'])
  })

  it('follows one within the page and stops one out of it', async () => {
    expect(await click('#%E6%9C%AB')).toEqual({ prevented: true, hash: '#%E6%9C%AB', scrolled: '末' })
    expect(await click('#', { known: false })).toEqual({ prevented: true, hash: '#', scrolled: 'top' })
    expect(await click('https://example.com/')).toEqual({ prevented: true, hash: '', scrolled: '' })
  })

  it('leaves alone what the page handles itself', async () => {
    const untouched = { prevented: false, hash: '', scrolled: '' }
    expect(await click('#a', { handled: true })).toEqual(untouched)
    expect(await click('javascript:go()')).toEqual(untouched)
    expect(await click(null)).toEqual(untouched)
  })
})
