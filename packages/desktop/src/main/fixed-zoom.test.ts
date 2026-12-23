import { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return { BrowserWindow: class { webContents = Object.assign(new EventEmitter(), { setZoomMode: vi.fn(), setZoomLevel: vi.fn() }) } }
})
import { keepActualSize } from './fixed-zoom'

describe('a window kept at its actual size', () => {
  it('leaves the shared zoom, and drops a zoom asked for before the page loads again', () => {
    const { webContents } = new BrowserWindow()
    keepActualSize(webContents)
    expect(webContents.setZoomMode).toHaveBeenCalledWith('manual')
    webContents.emit('did-start-navigation', {}, 'about:blank', false, false)
    expect(webContents.setZoomLevel).not.toHaveBeenCalled()
    webContents.emit('did-start-navigation', {}, 'file:///index.html', false, true)
    expect(webContents.setZoomLevel).toHaveBeenCalledWith(0)
  })
})
