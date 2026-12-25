import type { ChatHistoryResult } from './components/ChatFind'

// How far back a jump looks for an entry that is not loaded: far enough for any reply worth going
// back to, without reading a very long chat through for one that is gone.
export const JUMP_PAGES = 10

// Brings an entry into view wherever it is: shown, inside a turn's folded work, or in history not
// loaded yet. show: scrolls to it, false when it is not on the page. foldOf: the closed fold that
// holds it. settled: once the page has drawn what changed. left: the user has moved on, to another
// chat or another jump. missing: it is not in the chat, or too far back.
export async function jumpToEntry(key: string, chat: {
  show: (key: string) => boolean
  foldOf: (key: string) => string | null
  open: (fold: string) => void
  settled: () => Promise<void>
  loadOlder: () => Promise<ChatHistoryResult>
  left: () => boolean
}): Promise<'shown' | 'missing' | 'failed' | 'left'> {
  for (let pages = 0; ; pages++) {
    if (chat.show(key)) return 'shown'
    const fold = chat.foldOf(key)
    if (fold !== null) {
      chat.open(fold)
      await chat.settled()
      if (chat.left()) return 'left'
      return chat.show(key) ? 'shown' : 'missing'
    }
    if (pages === JUMP_PAGES) return 'missing'
    const loaded = await chat.loadOlder()
    if (chat.left()) return 'left'
    if (loaded !== 'loaded') return loaded === 'failed' ? 'failed' : 'missing'
    await chat.settled()
    if (chat.left()) return 'left'
  }
}
