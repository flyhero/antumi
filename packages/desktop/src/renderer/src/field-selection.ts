// What is selected in a text field, for the field drawn anew in its place to select again.
export type TextSelection = { anchor: number; head: number }

type Field = Pick<HTMLInputElement | HTMLTextAreaElement, 'value' | 'selectionStart' | 'selectionEnd' | 'selectionDirection'>

export function selectionOf(field: Field | null | undefined): TextSelection | undefined {
  if (!field) return undefined
  const start = field.selectionStart ?? field.value.length
  const end = field.selectionEnd ?? start
  return field.selectionDirection === 'backward' ? { anchor: end, head: start } : { anchor: start, head: end }
}

// The text may be another by now, so what is past its end selects its end.
export function within({ anchor, head }: TextSelection, length: number): TextSelection {
  return { anchor: Math.min(anchor, length), head: Math.min(head, length) }
}

export function selectAgain(field: HTMLInputElement | HTMLTextAreaElement | null, selection: TextSelection | null | undefined): void {
  if (!field || !selection) return
  const { anchor, head } = within(selection, field.value.length)
  field.setSelectionRange(Math.min(anchor, head), Math.max(anchor, head), head < anchor ? 'backward' : 'forward')
}
