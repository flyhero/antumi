import { QUIET_REPLY } from './quiet-reply'

// What a scheduled run is told first: it starts with nobody there to answer.
export const UNATTENDED_NOTE = '这是我预约的无人值守运行，现在没有人能回答你：不要停下来等我确认，直接做下去；做完后运行相关的检查和测试，总结做了什么、还有什么没做。遇到必须由我决定的问题，写清楚问题和你的建议后停下。'
// For a run of an agent the user holds to a mode that asks: what it asks waits for them.
export const UNATTENDED_WAITS_NOTE = '这是我预约的运行，我现在不一定在：需要我确认的操作照常提出，我回来后处理，不要为了绕开确认换一种做法；做完后运行相关的检查和测试，总结做了什么、还有什么没做。'
// For a wake-up the agent booked itself (wake_me), its own note after it.
export const WAKE_NOTE = '（这是你自己用 wake_me 约的叫醒，由 Antumi 按时发来，不是用户说的话。用户现在不一定在：需要他确认的操作照常提出，等他回来处理，不要为了绕开确认换一种做法。下面是你当时写给自己的。）'
// For a run asked to only look (a routine's 这次只读, a patrol): said after the note above, which it narrows.
export const LOOK_ONLY_NOTE = '这次只看不改：只阅读、检查和汇报，可以运行不改动项目的命令，不要修改、新建或删除文件，也不要提交或运行会写入项目的命令；需要改的写进总结，由我决定。'
// Ends a message nobody waits on the answer of (a routine's run, a wake-up): how to say there is
// nothing to say. Last and on its own, so a client from before it still knows the note at the start.
export const QUIET_RUN_NOTE = `（Antumi 附：没有需要告诉用户的，最后只回 ${QUIET_REPLY}，不加别的字。）`

// A routine's run names the routine before the note, so a client can say which one sent it.
const ROUTINE_PREFIX = '（定时任务「'
const ROUTINE_END = '」）'
const NOTES = [UNATTENDED_NOTE, UNATTENDED_WAITS_NOTE, WAKE_NOTE]

// quiet: whether it may be answered with nothing to say.
export function scheduledRunMessage(note: string, text: string, routine?: string | null, quiet = false): string {
  const message = `${routine ? `${ROUTINE_PREFIX}${routine}${ROUTINE_END}` : ''}${note}\n\n${text}`.trim()
  return quiet ? `${message}\n\n${QUIET_RUN_NOTE}` : message
}

// routine: the routine's title, null for a run from before titles or of a one-off schedule.
// note: what the agent was told, for a client to show on demand. text: what the run asked.
// wake: a wake-up the agent booked itself.
export type ScheduledRunMessage = { routine: string | null; note: string; text: string; wake?: true }

export function parseScheduledRun(message: string): ScheduledRunMessage | null {
  const trimmed = message.trimStart()
  let routine: string | null = null
  let rest = trimmed
  if (trimmed.startsWith(ROUTINE_PREFIX)) {
    const end = NOTES.map((note) => trimmed.indexOf(`${ROUTINE_END}${note}`, ROUTINE_PREFIX.length)).filter((at) => at > ROUTINE_PREFIX.length)
    if (end.length === 0) return null
    const at = Math.min(...end)
    routine = trimmed.slice(ROUTINE_PREFIX.length, at)
    rest = trimmed.slice(at + ROUTINE_END.length)
  }
  const said = NOTES.find((note) => rest.startsWith(note))
  if (!said) return null
  const note = rest.startsWith(LOOK_ONLY_NOTE, said.length) ? said + LOOK_ONLY_NOTE : said
  const quiet = rest.endsWith(`\n\n${QUIET_RUN_NOTE}`)
  const after = quiet ? rest.slice(note.length, -QUIET_RUN_NOTE.length).trimEnd() : rest.slice(note.length)
  // The note is the whole message, or a paragraph of its own: never the start of something the user wrote.
  if (after && !after.startsWith('\n\n')) return null
  return { routine, note: quiet ? `${note}${QUIET_RUN_NOTE}` : note, text: after.trimStart(), ...(said === WAKE_NOTE ? { wake: true as const } : {}) }
}

// Whether the turn the message began may end with nothing to say (quiet-reply.ts).
export const mayEndQuietly = (message: string): boolean => message.trimEnd().endsWith(QUIET_RUN_NOTE)
