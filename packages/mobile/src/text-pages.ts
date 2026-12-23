// A long text in pieces, each a Text of its own: one holding it all would stall the page as it is
// laid out. Cut at line ends, or inside a line longer than a piece, never between the two halves
// of one character.
const PAGE = 4_000

export function textPages(text: string, size = PAGE): string[] {
  const pages: string[] = []
  let start = 0
  while (text.length - start > size) {
    const line = text.lastIndexOf('\n', start + size)
    let end = line > start ? line : start + size
    if (end !== line && /[\ud800-\udbff]/.test(text[end - 1] ?? '')) end--
    pages.push(text.slice(start, end))
    start = end === line ? end + 1 : end
  }
  pages.push(text.slice(start))
  return pages
}
