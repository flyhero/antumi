// A long text in pieces, each a Text of its own, as the Android app's text-pages.ts: one holding it
// all would stall the page as it is laid out. Cut at line ends, or inside a line longer than a
// piece, never between the two halves of one character.
const PAGE = 4000

export function textPages(text: string, size: number = PAGE): string[] {
  const pages: string[] = []
  let start = 0
  while (text.length - start > size) {
    const line = text.lastIndexOf('\n', start + size)
    let end = line > start ? line : start + size
    if (end !== line) {
      const last = text.charCodeAt(end - 1)
      if (last >= 0xd800 && last <= 0xdbff) end -= 1
    }
    pages.push(text.slice(start, end))
    start = end === line ? end + 1 : end
  }
  pages.push(text.slice(start))
  return pages
}
