const formats = new Map<string, Intl.DateTimeFormat>()

// The calendar day at a moment in a time zone, as YYYY-MM-DD.
export function serviceDay(at: number, timeZone: string): string {
  let format = formats.get(timeZone)
  if (!format) formats.set(timeZone, format = new Intl.DateTimeFormat('en-US', { timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' }))
  const parts = new Map(format.formatToParts(at).map(({ type, value }) => [type, value]))
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`
}

// When that day ends there. Searched for rather than worked out: days are 23 to 25 hours long where
// clocks change, and a zone may even skip one.
export function serviceDayEnd(at: number, timeZone: string): number {
  const day = serviceDay(at, timeZone)
  let within = at
  let after = at + 26 * 60 * 60_000
  while (after - within > 1) {
    const middle = Math.floor((within + after) / 2)
    if (serviceDay(middle, timeZone) === day) within = middle
    else after = middle
  }
  return after
}
