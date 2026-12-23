import type { WebContents } from 'electron'

// Every window loads the same page, and Chromium keeps one zoom per page: a window drawn to the
// screen's own points (the notch, the pet) must not follow the main window's. Call before loading.
// 'isolated' would still let ⌘- zoom the window while it has the keyboard, and 'disabled' is lost
// on a reload. 'manual' only remembers the level asked for, but the next load would apply it: it is
// cleared as that load starts, since by the time it finishes the page is already zoomed.
export function keepActualSize(contents: WebContents): void {
  contents.setZoomMode('manual')
  contents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame) contents.setZoomLevel(0)
  })
}
