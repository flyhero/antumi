import { describe, expect, it, vi } from 'vitest'
import { applicationMenu, imageContextMenu } from './application-menu'

describe('application menu', () => {
  it('switches authored labels while preserving actions on macOS and Windows', () => {
    for (const platform of ['darwin', 'win32']) {
      const zh = applicationMenu('zh-CN', platform)
      const en = applicationMenu('en', platform)
      expect(en.map((item) => item.label)).toContain('Edit')
      expect(zh.map((item) => item.label)).toContain('编辑')
      const actions = (locale: 'zh-CN' | 'en') => JSON.stringify(applicationMenu(locale, platform), (key, value: unknown) => key === 'label' ? undefined : value)
      expect(actions('en')).toBe(actions('zh-CN'))
    }
    expect(applicationMenu('en', 'darwin')[0]?.label).toBe('Antumi')
    expect(applicationMenu('en', 'win32')[0]?.label).toBe('File')
  })
})

describe('image context menu', () => {
  const image = { mediaType: 'image', hasImageContents: true, srcURL: 'blob:file:///photo', x: 140, y: 82 } as const

  it.each([image.srcURL, 'antumi-preview://local/photo.jpg', 'antumi-agent-preview://page/plot.webp'])('copies the right-clicked image only on selection (%s)', (srcURL) => {
    const copy = vi.fn()
    const menu = imageContextMenu('zh-CN', { ...image, srcURL }, copy)
    expect(menu.map((item) => item.label)).toEqual(['复制图片'])
    expect(copy).not.toHaveBeenCalled()
    menu[0]?.click()
    expect(copy).toHaveBeenCalledWith(image.x, image.y)
  })

  it('leaves empty space, broken images and interface assets alone', () => {
    expect(imageContextMenu('en', { ...image, mediaType: 'none' }, vi.fn())).toEqual([])
    expect(imageContextMenu('en', { ...image, hasImageContents: false }, vi.fn())).toEqual([])
    expect(imageContextMenu('en', { ...image, srcURL: 'file:///assets/icon.png' }, vi.fn())).toEqual([])
  })
})
