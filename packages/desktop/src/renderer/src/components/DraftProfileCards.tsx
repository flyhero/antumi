import type { ReactNode } from 'react'

export type DraftProfileCard = {
  id: string
  name: string
  icon: ReactNode
  tag: string | null
  level: 'normal' | 'warning' | 'critical'
  note: string | null
}

// Saved agents' cards beside the bare ones in the same row on the new-conversation page.
export function DraftProfileCards({ cards, selected, disabled, onPick }: {
  cards: readonly DraftProfileCard[]
  selected: string | null
  disabled: boolean
  onPick: (id: string) => void
}) {
  return (
    <>
      {cards.map((card) => (
        <button
          key={card.id}
          type="button"
          role="radio"
          aria-checked={selected === card.id}
          aria-label={[card.name, card.note].filter(Boolean).join(', ')}
          className="chat-draft-agent"
          data-level={card.level}
          data-tooltip={[card.name, card.note].filter(Boolean).join(' · ')}
          disabled={disabled}
          onClick={() => onPick(card.id)}
        >
          {card.icon}
          <span className="chat-draft-agent-name">{card.name}</span>
          {card.tag && <span className="chat-draft-agent-tag">{card.tag}</span>}
        </button>
      ))}
    </>
  )
}
