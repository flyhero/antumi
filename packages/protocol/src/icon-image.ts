// Files that carry an icon's image: a plugin's logo or a custom provider's icon. They are shown in
// an <img>, where an SVG can run nothing and fetch nothing anyway; these rules hold the file to that
// on its own, wherever it is shown. The plugin market's scan uses the same rules
// (flyhero/antumi-plugins, market/manifest-contract.mjs): change both together.

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function isPng(data: Uint8Array): boolean {
  return data.byteLength >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((value, index) => data[index] === value)
}

export function pngProblem(data: Uint8Array): string | null {
  return isPng(data) ? null : ' 不是 PNG 图片（内容与扩展名不符）'
}

const FRAGMENT = /^#[A-Za-z_][\w.:-]*$/
const SVG_REFUSED: readonly [RegExp, string][] = [
  [/<!(?:ENTITY|DOCTYPE)/i, ' 不能含 DOCTYPE 或实体声明'],
  [/<(?:[\w.-]+:)?script\b/i, ' 不能含 <script>'],
  [/foreignObject/i, ' 不能含 foreignObject'],
  [/<(?:[\w.-]+:)?image\b/i, ' 不能含 <image>'],
  [/(?:^|[\s"'/;])on[\w.:-]*\s*=/i, ' 不能含 on… 事件属性'],
  // CSS that fetches, or an escape that would hide a url( from the check below.
  [/@import/i, ' 不能含 CSS @import'],
  [/\\/, ' 不能含反斜杠（CSS 转义可能藏起要加载的地址）']
]

export function svgProblem(data: Uint8Array): string | null {
  if (isPng(data)) return ' 是 PNG 图片（内容与扩展名不符）'
  let text: string
  // The decoder drops a leading BOM.
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { return ' 不是 UTF-8 文本的 SVG' }
  if (text.includes('\0')) return ' 不是文本的 SVG'
  for (const [pattern, problem] of SVG_REFUSED) if (pattern.test(text)) return problem
  for (const match of text.matchAll(/(?:^|[\s"'/])((?:[\w.-]+:)?href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)) {
    if (!FRAGMENT.test((match[2] ?? match[3] ?? match[4] ?? '').trim())) return ` 的 ${match[1] ?? 'href'} 只能指向文件内的 #id`
  }
  for (const match of text.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))/gi)) {
    if (!FRAGMENT.test((match[1] ?? match[2] ?? match[3] ?? '').trim())) return ' 的 url() 只能指向文件内的 #id'
  }
  // After an XML declaration, comments and white space, the first element is <svg.
  let rest = text.replace(/^\s*<\?xml\s[\s\S]*?\?>/, '')
  for (let before = ''; before !== rest;) {
    before = rest
    rest = rest.replace(/^\s+/, '').replace(/^<!--[\s\S]*?-->/, '')
  }
  return /^<svg[\s/>]/.test(rest) ? null : ' 不是以 <svg> 为根元素的 SVG'
}
