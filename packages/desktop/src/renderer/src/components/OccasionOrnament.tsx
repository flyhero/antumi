import { useEffect, useRef, useState } from 'react'
import dragonBoat from '../assets/occasions/dragon-boat.svg?raw'
import envelope from '../assets/occasions/envelope.svg'
import newYear from '../assets/occasions/new-year.svg?raw'
import springFestival from '../assets/occasions/spring-festival.svg?raw'
import { markLetterRead, useDueLetter } from '../due-letter'
import type { Festival } from '../festivals'
import { t } from '../i18n'
import { usePreferences } from '../preferences'
import { useRoomAtEnd } from '../room-at-end'
import { LetterDialog } from './LetterDialog'
import './occasions.css'

const SCENES: Record<Festival, string> = { newYear, springEve: springFestival, spring: springFestival, dragonBoat }
// What a picture takes, and an envelope with its words beside it.
const WIDTHS = [132, 290] as const
// How long a scene moves (occasions.css): the pointer coming back meanwhile does not start it over.
const MOVES_MS = 2400

// What stands on the new conversation's input for the day: a letter's envelope, and once that is put
// away, or without one, the festival's scene. Last in the row above the input, and only where that
// row leaves it room.
export function OccasionOrnament({ festival }: { festival: Festival | null }) {
  const ref = useRef<HTMLDivElement>(null)
  const room = useRoomAtEnd(ref, WIDTHS)
  const due = useDueLetter()
  const read = usePreferences((s) => s.letters.read)
  const [open, setOpen] = useState(false)
  const waiting = due && read < due.letter
  return (
    <div ref={ref} className="occasion-ornament">
      {waiting ? room > 0 && <Envelope words={room > 1} onOpen={() => { setOpen(true); markLetterRead(due.letter) }} />
        : due !== undefined && festival && room > 0 && !open && <Scene drawing={SCENES[festival]} />}
      {open && due && <LetterDialog due={due} onClose={() => setOpen(false)} />}
    </div>
  )
}

// Moves for a moment as it appears and when pointed at, and is still otherwise.
function Scene({ drawing }: { drawing: string }) {
  const [plays, setPlays] = useState(0)
  const since = useRef(0)
  useEffect(() => { since.current = performance.now() }, [plays])
  return (
    <div className="occasion-scene" aria-hidden="true" onPointerEnter={() => { if (performance.now() - since.current > MOVES_MS) setPlays(plays + 1) }}>
      <div key={plays} dangerouslySetInnerHTML={{ __html: drawing }} />
    </div>
  )
}

function Envelope({ words, onOpen }: { words: boolean; onOpen: () => void }) {
  const hint = t('Letters.open')
  return (
    <button type="button" className="occasion-letter" aria-label={hint} data-tooltip={words ? undefined : hint} data-tooltip-side="top-end" onClick={onOpen}>
      {words && <span className="occasion-letter-words">{hint}</span>}
      <span className="occasion-envelope"><img src={envelope} alt="" draggable={false} /></span>
    </button>
  )
}
