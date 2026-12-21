import { describe, expect, it } from 'vitest'
import { debHardLinks } from './deb-hard-links.mjs'

describe('deb hard links', () => {
  it('finds the hard link entries of a package listing', () => {
    const listing = [
      '-rw-r--r-- 0/0 670798 2026-12-19 23:17 ./usr/share/icons/hicolor/1024x1024/apps/antumi.png',
      'hrw-r--r-- 0/0      0 2026-12-19 23:17 ./opt/Antumi/resources/icons/icon-win.png link to ./usr/share/icons/hicolor/1024x1024/apps/antumi.png',
      'lrwxrwxrwx 0/0      0 2026-12-19 23:17 ./usr/bin/antumi -> ../../opt/Antumi/antumi'
    ].join('\n')
    expect(debHardLinks(listing)).toEqual([listing.split('\n')[1]])
  })

  it('finds nothing in a package without them', () => {
    expect(debHardLinks('drwxr-xr-x 0/0 0 2026-12-19 23:17 ./opt/\n-rw-r--r-- 0/0 5 2026-12-19 23:17 ./opt/a')).toEqual([])
  })
})
