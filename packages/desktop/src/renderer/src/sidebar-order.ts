import { useRef, useState, type DragEvent } from 'react'

export function applySidebarOrder<T>(items: readonly T[], order: readonly string[], idOf: (item: T) => string): T[] {
  const positions = new Map(order.map((id, index) => [id, index]))
  return items.toSorted((a, b) => (positions.get(idOf(a)) ?? order.length) - (positions.get(idOf(b)) ?? order.length))
}

type Edge = 'before' | 'after'

export function moveSidebarItem(saved: readonly string[], current: readonly string[], id: string, target: string, edge: Edge): string[] | undefined {
  if (id === target || !current.includes(id) || !current.includes(target)) return
  // Retain entries hidden by the current view so restoring it does not discard their order.
  const order = [...new Set([...saved, ...current])].filter((entry) => entry !== id)
  order.splice(order.indexOf(target) + (edge === 'after' ? 1 : 0), 0, id)
  return order
}

type RowLocation = { scope: string; id: string }
type DropLocation = RowLocation & { edge: Edge }

function dropLocation(event: DragEvent<HTMLElement>, target: RowLocation): DropLocation {
  const { top, height } = event.currentTarget.getBoundingClientRect()
  return { ...target, edge: event.clientY < top + height / 2 ? 'before' : 'after' }
}

export function useSidebarOrderDrag(onMove: (source: RowLocation, target: DropLocation) => void) {
  const source = useRef<RowLocation | null>(null)
  const [hover, setHover] = useState<DropLocation | null>(null)

  const finish = () => {
    source.current = null
    setHover(null)
  }

  const match = ({ scope, id }: RowLocation) => source.current?.scope === scope && source.current.id !== id

  return {
    start: (item: RowLocation) => { source.current = item },
    finish,
    target: (item: RowLocation) => ({
      'data-sidebar-drop': hover?.scope === item.scope && hover.id === item.id ? hover.edge : undefined,
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!match(item)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const next = dropLocation(event, item)
        setHover((previous) => previous?.scope === next.scope && previous.id === next.id && previous.edge === next.edge ? previous : next)
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        setHover((previous) => previous?.scope === item.scope && previous.id === item.id ? null : previous)
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        const dragging = source.current
        if (!dragging || !match(item)) return
        event.preventDefault()
        onMove(dragging, dropLocation(event, item))
        finish()
      },
    }),
  }
}
