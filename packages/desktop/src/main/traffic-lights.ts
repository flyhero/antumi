// The lights sit in the middle of the title bar's row: the pane headers' height, or the lower title
// bar of its own the renderer shows with the menu collapsed to icons (styles.css, window-frame.css).
// The row grows and shrinks with the page's zoom; the lights are the system's, always in points.
const ROW = 52
const COMPACT_ROW = 40
const LIGHT_SIZE = 14

export function trafficLights(compact: boolean, zoom: number): { x: number; y: number } {
  return { x: 20, y: Math.max(0, Math.round(((compact ? COMPACT_ROW : ROW) * zoom - LIGHT_SIZE) / 2)) }
}
