const CHECK_MS = 25
const GIVE_UP_MS = 5000

interface CopiedItem { types: readonly string[]; getType(type: 'text/html' | 'image/png'): Promise<Blob> }

// Chromium puts the image's address on the clipboard beside its pixels. Ours open nowhere else, so a
// rich text editor would paste a broken image, and a preview's names a file on this computer: once the
// copy lands, only the pixels stay. Nothing tells when it lands but its own markup.
export async function copyImageOnly(srcURL: string, copy: () => void, clipboard: { read(): Promise<readonly CopiedItem[]>; keep(png: Blob): Promise<void> }): Promise<boolean> {
  copy()
  const until = Date.now() + GIVE_UP_MS
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS))
    try {
      for (const item of await clipboard.read()) {
        if (!item.types.includes('text/html') || !item.types.includes('image/png')) continue
        const markup = await (await item.getType('text/html')).text()
        if (!markup.replaceAll('&#39;', "'").replaceAll('&amp;', '&').includes(srcURL)) continue
        await clipboard.keep(await item.getType('image/png'))
        return true
      }
    } catch {
      // Another program can hold the clipboard, or change it between the two reads.
    }
  }
  return false
}
