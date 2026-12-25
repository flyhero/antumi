import { afterEach, describe, expect, it } from 'vitest'
import { placesDescription } from './backend-location-labels'
import { setLocale } from './i18n'

afterEach(() => setLocale('zh-CN'))

describe('what the runtime location page says can be connected', () => {
  it('names WSL only where this computer has it', () => {
    setLocale('zh-CN')
    expect(placesDescription({ ssh: true, wsl: 'no' })).toContain('本机和服务器')
    expect(placesDescription({ ssh: true, wsl: 'no' })).not.toContain('WSL')
    expect(placesDescription(null)).not.toContain('WSL')
    expect(placesDescription({ ssh: true, wsl: 'listed' })).toContain('本机、WSL 发行版和服务器')
    expect(placesDescription({ ssh: true, wsl: 'unlisted' })).toContain('WSL 发行版')
  })

  it('leaves servers out where there is no ssh to reach one with', () => {
    setLocale('zh-CN')
    expect(placesDescription({ ssh: false, wsl: 'listed' })).toContain('本机和 WSL 发行版')
    expect(placesDescription({ ssh: false, wsl: 'listed' })).not.toContain('服务器')
  })
})
