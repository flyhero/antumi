import { memo, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { t } from '../i18n'
import { useReducedMotion } from '../reduced-motion'
import { messageInView, type SentMessage } from '../sent-messages'
import { useDictationMeter } from '../voice/dictation-meter'
import { VoiceBars } from '../voice/voice-bars'
import './chat-message-list.css'

// A message this close under the top edge is the one being read.
const READING_SLACK = 48
const CARD_MARGIN = 8
// How far a tick reaches out by its distance from the one pointed at.
const REACH = [1, 0.7, 0.4, 0.2]

type Props = {
  conversationId: string
  messages: readonly SentMessage[]
  // The chat's scrolling list, which holds the messages.
  list: RefObject<HTMLDivElement | null>
  replyTo: (key: string) => string
  onJump: (key: string) => void
}

function titleOf(message: SentMessage): string {
  return message.text.replace(/\s+/g, ' ').trim() || t('ChatComposer.imagesOnly')
}

// Every message the user sent, as a tick each down the chat's left edge: pointing at one shows it
// with its answer, a click goes there. While the user dictates, the ticks move with their voice.
export const ChatMessageList = memo(function ChatMessageList({ conversationId, messages, list, replyTo, onJump }: Props) {
  const frame = useRef<HTMLElement>(null)
  const ticks = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const [pointed, setPointed] = useState<string | null>(null)
  const [reading, setReading] = useState(0)
  const shown = messages.length > 1
  const pointedAt = messages.findIndex((message) => message.key === pointed)
  const open = messages[pointedAt]

  useEffect(() => {
    const element = list.current
    if (!element || !shown) return
    let frameId = 0
    const read = () => {
      frameId = 0
      const entries = new Map([...element.querySelectorAll<HTMLElement>('[data-user]')].map((entry) => [entry.dataset.entryKey, entry.offsetTop]))
      const tops = messages.map((message) => entries.get(message.key) ?? Infinity)
      setReading(messageInView(tops, { top: element.scrollTop, height: element.clientHeight, content: element.scrollHeight }, READING_SLACK))
    }
    const later = () => { frameId ||= requestAnimationFrame(read) }
    later()
    element.addEventListener('scroll', later, { passive: true })
    return () => {
      element.removeEventListener('scroll', later)
      cancelAnimationFrame(frameId)
    }
  }, [list, messages, shown])

  // More ticks than fit scroll on their own; the one being read stays among those in view.
  useEffect(() => {
    const element = ticks.current
    const tick = element?.children[reading]
    if (!element || !(tick instanceof HTMLElement) || element.matches(':hover, :focus-within')) return
    element.scrollTop = tick.offsetTop - element.clientHeight / 2
  }, [reading, messages.length])

  // Beside its tick, kept whole within the list.
  useLayoutEffect(() => {
    const box = card.current
    const around = frame.current
    const tick = ticks.current?.children[pointedAt]
    if (!box || !around || !tick) return
    const middle = tick.getBoundingClientRect().top - around.getBoundingClientRect().top
    const lowest = around.clientHeight - box.offsetHeight - CARD_MARGIN
    box.style.top = `${Math.max(CARD_MARGIN, Math.min(middle - 20, lowest))}px`
  }, [pointedAt, open])

  const meter = useDictationMeter(conversationId)
  const still = useReducedMotion()
  const dancing = shown && !still ? meter : null
  useEffect(() => {
    const element = ticks.current
    if (!dancing || !element) return
    const all = () => [...element.children].filter((child) => child instanceof HTMLElement)
    const bars = new VoiceBars()
    let frameId = 0
    let last = 0
    let heard: Float32Array | null = null
    const draw = (now: number) => {
      const { speaking } = dancing.read()
      const frame = dancing.frame()
      if (frame !== heard || !speaking) bars.hear(frame, speaking)
      heard = frame
      const moving = bars.step(last ? now - last : 16)
      last = now
      // The ticks in view span the voice, its high notes at the top.
      const shownTicks = all()
      const pitch = element.scrollHeight / shownTicks.length
      const first = element.scrollTop / pitch
      const span = Math.max(1, element.clientHeight / pitch - 1)
      shownTicks.forEach((tick, index) => tick.style.setProperty('--beat', bars.reach(1 - (index - first) / span).toFixed(3)))
      // Silence stops the frames; the next word starts them again.
      frameId = moving || speaking ? requestAnimationFrame(draw) : 0
    }
    const wake = () => {
      if (frameId || !dancing.read().speaking) return
      last = 0
      frameId = requestAnimationFrame(draw)
    }
    wake()
    const unsubscribe = dancing.subscribe(wake)
    return () => {
      unsubscribe()
      cancelAnimationFrame(frameId)
      for (const tick of all()) tick.style.removeProperty('--beat')
    }
  }, [dancing])

  if (!shown) return null

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = messages.findIndex((_, index) => ticks.current?.children[index] === event.target)
    const to = event.key === 'ArrowDown' ? from + 1 : event.key === 'ArrowUp' ? from - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? messages.length - 1 : -1
    const tick = ticks.current?.children[to]
    if (from < 0 || !(tick instanceof HTMLElement)) return
    event.preventDefault()
    tick.focus()
  }

  const reply = open ? replyTo(open.key) : ''
  return (
    <nav ref={frame} className="chat-message-list" aria-label={t('ChatMessageList.yourSentMessages')}>
      <div
        ref={ticks}
        className="chat-message-ticks"
        data-dancing={dancing ? true : undefined}
        onKeyDown={onKeyDown}
        onPointerLeave={() => setPointed(null)}
        // Too few ticks to scroll: the wheel goes on to the chat they lie over.
        onWheel={(event) => {
          const { scrollHeight, clientHeight } = event.currentTarget
          if (scrollHeight <= clientHeight) list.current?.scrollBy({ top: event.deltaY })
        }}
      >
        {messages.map((message, index) => (
          <button
            key={message.key}
            type="button"
            className="chat-message-tick"
            aria-label={titleOf(message)}
            aria-current={index === reading || undefined}
            tabIndex={index === Math.min(reading, messages.length - 1) ? 0 : -1}
            style={{ '--tick-reach': open ? REACH[Math.abs(index - pointedAt)] : undefined }}
            onPointerEnter={() => setPointed(message.key)}
            onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) setPointed(message.key) }}
            onBlur={() => setPointed(null)}
            onClick={() => onJump(message.key)}
          />
        ))}
      </div>
      {open && (
        <div ref={card} className="chat-message-card" aria-hidden="true">
          <div className="chat-message-card-title">{titleOf(open)}</div>
          {reply && <div className="chat-message-card-reply">{reply}</div>}
        </div>
      )}
    </nav>
  )
}, (before, after) => before.conversationId === after.conversationId && before.list === after.list && before.replyTo === after.replyTo && before.onJump === after.onJump
  // A streaming reply gives a new but equal list every time.
  && before.messages.length === after.messages.length && before.messages.every((message, index) => message.key === after.messages[index]?.key && message.text === after.messages[index]?.text))
