import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileCandidates, fileReference, isImagePath, linkTarget, previewUrl, replyFolders } from './file-links'

afterEach(() => vi.unstubAllGlobals())

describe('fileReference', () => {
  it('reads Windows paths and filenames containing spaces or Unicode', () => {
    expect(fileReference('C:\\repo\\文件 名.ts:12')).toEqual({ path: 'C:\\repo\\文件 名.ts', line: 12 })
    expect(fileReference('src/文件 名.java:8')).toEqual({ path: 'src/文件 名.java', line: 8 })
    expect(fileReference('\\\\host\\share\\a.ts')).toEqual({ path: '\\\\host\\share\\a.ts', line: null })
  })
  it('reads a file name, with its line, out of inline code', () => {
    expect(fileReference('src/app.ts:42')).toEqual({ path: 'src/app.ts', line: 42 })
    expect(fileReference('greet.js')).toEqual({ path: 'greet.js', line: null })
    expect(fileReference('../api/ping.js')).toEqual({ path: '../api/ping.js', line: null })
    expect(fileReference('/etc/hosts')).toEqual({ path: '/etc/hosts', line: null })
  })

  it('reads a document by its bare name', () => {
    for (const name of ['report.docx', '季度 报表.xlsx', 'out/slides.PPTX', 'paper.pdf', 'rows.csv', 'old.doc', 'old.xls', 'macro.xlsm', 'old.ppt']) expect(fileReference(name)).toEqual({ path: name, line: null })
  })

  it('leaves code that only looks a little like a path alone', () => {
    for (const text of ['module.exports', 'v1.2.3', 'origin/main', 'hello()', 'git status', 'https://example.com/a.js']) {
      expect(fileReference(text)).toBeNull()
    }
  })
})

describe('a folder written with its closing slash', () => {
  it('is read by its whole path, without the slash', () => {
    expect(fileReference('/Users/me/Downloads/菜单-20261231/')).toEqual({ path: '/Users/me/Downloads/菜单-20261231', line: null })
    expect(fileReference('~/Downloads/out/')).toEqual({ path: '~/Downloads/out', line: null })
    expect(fileReference('C:\\Users\\me\\out\\')).toEqual({ path: 'C:\\Users\\me\\out', line: null })
  })

  it('is left alone when relative, bare or given a line', () => {
    for (const text of ['src/components/', './', '../', '~/', '/', '//', '/a/b:12/']) expect(fileReference(text)).toBeNull()
  })
})

describe('replyFolders', () => {
  it('takes the folders a reply names, and those of the files it names, by whole path', () => {
    const text = '- **`2-原文.md`**\n\n文件在 `/Users/me/Downloads/菜单/`\n另见 `~/notes/a.md:3`、[图](/tmp/shots/a.png) 和 [夹](</Users/me/My Files/>)。'
    expect(replyFolders(text)).toEqual(['/Users/me/Downloads/菜单', '~/notes', '/tmp/shots', '/Users/me/My Files'])
  })

  it('takes nothing relative, on the web or outside code and links', () => {
    expect(replyFolders('`src/a.ts` `docs/` [x](https://example.com/a/) /Users/me/plain/')).toEqual([])
  })

  it('stops at a handful', () => {
    expect(replyFolders(Array.from({ length: 20 }, (_, i) => `\`/tmp/${i}/\``).join(' '))).toHaveLength(8)
  })
})

describe('fileCandidates', () => {
  it('looks for a relative path under each folder, the primary first', () => {
    expect(fileCandidates('../api/ping.js', ['/wt/web', '/wt/api'])).toEqual(['/wt/api/ping.js'])
    expect(fileCandidates('src/a.ts', ['/wt/web', '/wt/api'])).toEqual(['/wt/web/src/a.ts', '/wt/api/src/a.ts'])
    expect(fileCandidates('/abs/a.ts', ['/wt/web'])).toEqual(['/abs/a.ts'])
  })

  it('joins onto a Windows folder in its own style', () => {
    expect(fileCandidates('src/a.ts', ['C:\\wt\\web'])).toEqual(['C:\\wt\\web\\src\\a.ts'])
    expect(fileCandidates('..\\api\\ping.js', ['C:\\wt\\web'])).toEqual(['C:\\wt\\api\\ping.js'])
    expect(fileCandidates('D:\\abs\\a.ts', ['C:\\wt\\web'])).toEqual(['D:\\abs\\a.ts'])
  })
})

describe('linkTarget', () => {
  it('normalizes Windows and UNC file URLs without dropping their authority', () => {
    expect(linkTarget('file:///C:/repo/a.ts#L8')).toEqual({ kind: 'file', path: 'C:/repo/a.ts', line: 8 })
    expect(linkTarget('file://host/share/a.ts')).toEqual({ kind: 'file', path: '//host/share/a.ts', line: null })
  })
  it('sends http and https links to the browser', () => {
    expect(linkTarget('https://example.com/a')).toEqual({ kind: 'web', href: 'https://example.com/a' })
    expect(linkTarget('http://localhost:5173/')).toEqual({ kind: 'web', href: 'http://localhost:5173/' })
  })

  it('reads a path, a file URL or a relative name as a file, with the line it points at', () => {
    expect(linkTarget('/private/tmp/antumi-awake-preview-narrow.png')).toEqual({ kind: 'file', path: '/private/tmp/antumi-awake-preview-narrow.png', line: null })
    expect(linkTarget('file:///Users/me/My%20Shots/a.png')).toEqual({ kind: 'file', path: '/Users/me/My Shots/a.png', line: null })
    expect(linkTarget('src/app.ts:42')).toEqual({ kind: 'file', path: 'src/app.ts', line: 42 })
    expect(linkTarget('app.ts:42:7')).toEqual({ kind: 'file', path: 'app.ts', line: 42 })
    expect(linkTarget('Dockerfile:12')).toEqual({ kind: 'file', path: 'Dockerfile', line: 12 })
    expect(linkTarget('/repo/src/app.ts#L10-L20')).toEqual({ kind: 'file', path: '/repo/src/app.ts', line: 10 })
    expect(linkTarget('C:/repo/a.ts')).toEqual({ kind: 'file', path: 'C:/repo/a.ts', line: null })
    expect(linkTarget('C:%5Crepo%5Ca.ts')).toEqual({ kind: 'file', path: 'C:\\repo\\a.ts', line: null })
  })

  it('leaves anchors and other schemes alone, but opens a note in Obsidian', () => {
    for (const href of ['#usage', 'mailto:me@example.com', 'mailto:123', 'tel:12345', 'vscode://file/a.ts', 'javascript:alert(1)', 'javascript:123', 'data:123', 'vbscript:1', 'java\tscript:alert(1)']) {
      expect(linkTarget(href)).toBeNull()
    }
    expect(linkTarget('obsidian://open?vault=notes&file=Daily%2F2026-10-13')).toEqual({ kind: 'app', href: 'obsidian://open?vault=notes&file=Daily%2F2026-10-13' })
  })
})

describe('images', () => {
  it('knows an image by its extension', () => {
    expect(isImagePath('/tmp/shot.PNG')).toBe(true)
    expect(isImagePath('docs/diagram.svg')).toBe(true)
    for (const extension of ['jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico']) expect(isImagePath(`/tmp/photo.${extension}`)).toBe(true)
    expect(isImagePath('/tmp/notes.md')).toBe(false)
  })

  it('escapes each part of the path for the preview protocol', () => {
    expect(previewUrl('local', '/Users/me/My Shots/#1.png')).toBe('antumi-preview://local/Users/me/My%20Shots/%231.png')
    expect(previewUrl('local', 'C:\\Users\\me\\My Shots\\#1.png')).toBe('antumi-preview://local/C:/Users/me/My%20Shots/%231.png')
  })

  it('names the host a picture is on, whatever the path says', () => {
    expect(previewUrl('ssh:dev@box', '/repo/a.png')).toBe('antumi-preview://ssh.x64657640626f78/repo/a.png')
    expect(previewUrl('ssh:dev@box', 'antumi-preview://local/etc/a.png')).toMatch(/^antumi-preview:\/\/ssh\.x64657640626f78\//)
    expect(previewUrl('ssh:dev@box', '61/a.png')).toBe('antumi-preview://ssh.x64657640626f78/61/a.png')
  })

  it('reads through the web gateway in a browser', () => {
    vi.stubGlobal('window', { antumi: { web: { fileUrl: (path: string) => `/files/key${path}` } } })
    expect(previewUrl('local', '/Users/me/My Shots/#1.png')).toBe('/files/key/Users/me/My%20Shots/%231.png')
  })
})
