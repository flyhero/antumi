import { describe, expect, it } from 'vitest'
import { applicationMenu } from './application-menu'
import { hasNativeText, loadNativeText, nativeText } from './native-text'
import { trayMenuTemplate } from './system-tray'

describe('native text', () => {
  it('loads a language that is not bundled, falling back to English for what it lacks', async () => {
    expect(hasNativeText('pt-BR')).toBe(true)
    expect(hasNativeText('xx')).toBe(false)
    expect(nativeText('pt-BR', 'Native.file')).toBe('File')
    await loadNativeText('pt-BR')
    const menu = applicationMenu('pt-BR', 'win32')
    expect(menu.map((item) => item.label).slice(0, 2)).toEqual(['Arquivo', 'Edit'])
    expect(trayMenuTemplate('pt-BR', { onShow: () => {}, onQuit: () => {} }).map((item) => 'label' in item ? item.label : null)).toEqual(['Mostrar o Antumi', null, 'Sair do Antumi'])
  })
})
