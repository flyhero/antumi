import { t, useLocale } from '../i18n'
import { createContext, useContext, useRef, type RefObject } from 'react'
import Markdown, { type Components } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type { ResolvedFile } from '@antumi/protocol'
import { rehypeMath, remarkFileGenerics, remarkMathSyntax, remarkPlugins } from '../markdown-syntax'
import { codeBlockOf } from '../markdown-code-block'
import { findMarkdownAnchor, rehypeHeadingAnchors } from '../markdown-anchors'
import { showChatFile } from '../file-actions'
import type { FileScope } from '../file-tabs'
import type { MarkdownThemePack } from '../markdown-theme-packs'
import { ChatDiagram } from './ChatDiagram'
import { CopyButton } from './CopyButton'
import { MarkdownSurface } from './MarkdownSurface'
import type { ReadingPreferences } from '../reading-style'
import { isAbsolutePath, isSafePreviewImagePath, linkTarget, previewUrl, urlPath, type FileReference } from '../file-links'

// Relative links and images belong to this document, including on Windows.
export function markdownFileReference(href: string, path: string): FileReference | null {
  const target = linkTarget(href)
  if (target?.kind !== 'file') return null
  if (isAbsolutePath(target.path)) return target
  const relative = target.path.split(/[\\/]/).map(encodeURIComponent).join('/')
  const resolved = linkTarget(new URL(relative, `file://${urlPath(path)}`).href)
  return resolved?.kind === 'file' ? { path: resolved.path, line: target.line } : null
}

type HastNode = {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

// Preserve verified local file targets across rehype-sanitize, which strips schemes like file:, C:, or app.ts:12.
function rehypePreserveFileLinks() {
  return (tree: HastNode): void => {
    const walk = (node: HastNode): void => {
      if (node.type === 'element' && node.properties) {
        delete node.properties.dataFileHref
        delete node.properties.dataFileSrc
        if (node.tagName === 'a' && typeof node.properties.href === 'string') {
          const href = node.properties.href.trim()
          if (linkTarget(href)?.kind === 'file') node.properties.dataFileHref = href
        }
        if (node.tagName === 'img' && typeof node.properties.src === 'string') {
          const src = node.properties.src.trim()
          const target = linkTarget(src)
          if (target?.kind === 'file' && isSafePreviewImagePath(target.path)) node.properties.dataFileSrc = src
        }
      }
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree)
  }
}

export const fileRemarkPlugins = [...remarkPlugins, remarkFileGenerics, remarkMathSyntax]
const schema: typeof defaultSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    a: [...(defaultSchema.attributes?.a ?? []), 'dataFileHref'],
    img: [...(defaultSchema.attributes?.img ?? []), 'dataFileSrc'],
    blockquote: [...(defaultSchema.attributes?.blockquote ?? []), ['className', 'chat-alert'], ['dataAlert', 'note', 'tip', 'important', 'warning', 'caution']],
    code: [['className', /^language-./, 'math-inline', 'math-display']]
  }
}
const sanitizeFile = () => rehypeSanitize(schema)
export const fileRehypePlugins = [rehypeRaw, rehypePreserveFileLinks, rehypeHeadingAnchors, sanitizeFile, rehypeMath, rehypeHighlight]
// rehype-sanitize prefixes ids itself; a second prefix from remark-rehype would break footnote links.
export const fileRemarkRehypeOptions = { clobberPrefix: '' }

type FileMarkdownScope = {
  file: ResolvedFile
  scope: FileScope
  surface: RefObject<HTMLDivElement | null>
}

const FileMarkdownContext = createContext<FileMarkdownScope | null>(null)

function scrollToAnchor(surface: HTMLDivElement | null, fragment: string): void {
  if (!surface) return
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  const behavior: ScrollBehavior = reduced ? 'auto' : 'smooth'
  const scroller = surface.closest('.file-markdown-scroll, .markdown-theme-preview')
  if (!fragment) {
    if (scroller) scroller.scrollTo({ top: 0, behavior })
    else surface.scrollIntoView({ behavior, block: 'start' })
    return
  }
  const target = findMarkdownAnchor(surface, fragment)
  if (!target) return
  if (scroller) {
    const top = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    scroller.scrollTo({ top: Math.max(0, top), behavior })
    return
  }
  target.scrollIntoView({ behavior, block: 'start' })
}

// Module-level components so parent rerenders do not remount ChatDiagram and reset its state.
const pre: Components['pre'] = ({ node, ...props }) => {
  const { language, source, diagram } = codeBlockOf(node)
  if (diagram) return <ChatDiagram source={source} code={<pre className="code__pre" {...props} />} />
  return (
    <div className="chat-code">
      <div className="chat-code-header">
        <span className="chat-code-language">{language ?? ''}</span>
        <span className="chat-code-actions">
          <CopyButton text={source} label={t('ChatContextMenu.copyCode')} />
        </span>
      </div>
      <pre className="code__pre" {...props} />
    </div>
  )
}

const components: Components = {
  pre,
  a: ({ node, href, id, children, title, 'aria-label': ariaLabel, 'aria-describedby': ariaDescribedBy }) => {
    const context = useContext(FileMarkdownContext)
    const fileHref = typeof node?.properties.dataFileHref === 'string' ? node.properties.dataFileHref : undefined
    const legacyName = typeof node?.properties.name === 'string' ? node.properties.name : undefined
    const footnoteRef = node?.properties.dataFootnoteRef !== undefined ? '' : undefined
    const footnoteBackref = node?.properties.dataFootnoteBackref !== undefined ? '' : undefined
    const anchorId = id ?? legacyName
    const rawHref = href || fileHref
    const reference = context && rawHref ? markdownFileReference(rawHref, context.file.path) : null
    if (context && reference) {
      return <button type="button" id={anchorId} className="chat-link" title={reference.path} onClick={() => void showChatFile(context.scope, reference)}>{children}</button>
    }
    if (href?.startsWith('#')) {
      return <a
        href={href}
        id={anchorId}
       
        title={title}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        data-footnote-ref={footnoteRef}
        data-footnote-backref={footnoteBackref}
        onClick={(event) => { event.preventDefault(); scrollToAnchor(context?.surface.current ?? null, href.slice(1)) }}
      >{children}</a>
    }
    if (!href) {
      return <a id={anchorId} title={title}>{children}</a>
    }
    return <a href={href} id={anchorId} title={title} target="_blank" rel="noreferrer">{children}</a>
  },
  img: ({ node, src, alt, width, height }) => {
    const context = useContext(FileMarkdownContext)
    const fileSrc = typeof node?.properties.dataFileSrc === 'string' ? node.properties.dataFileSrc : undefined
    const rawSrc = (typeof src === 'string' && src) || fileSrc
    const reference = context && rawSrc ? markdownFileReference(rawSrc, context.file.path) : null
    if (reference && isSafePreviewImagePath(reference.path)) {
      return <img src={previewUrl(reference.path)} alt={alt ?? ''} width={width} height={height} loading="lazy" />
    }
    if (typeof src === 'string' && linkTarget(src)?.kind === 'web') {
      return <a href={src} target="_blank" rel="noreferrer">{alt || t('FileMarkdown.image')}</a>
    }
    return <span>{alt || t('FileMarkdown.image')}</span>
  }
}

export function FileMarkdown({ text, file, scope, theme = 'default', packs = [], reading }: { text: string; file: ResolvedFile; scope: FileScope; theme?: string; packs?: readonly MarkdownThemePack[]; reading?: ReadingPreferences }) {
  useLocale((state) => state.locale)
  const surface = useRef<HTMLDivElement>(null)
  return <MarkdownSurface ref={surface} className="file-markdown" theme={theme} packs={packs} reading={reading}>
    <FileMarkdownContext.Provider value={{ file, scope, surface }}>
      <Markdown remarkPlugins={fileRemarkPlugins} remarkRehypeOptions={fileRemarkRehypeOptions} rehypePlugins={fileRehypePlugins} components={components}>{text}</Markdown>
    </FileMarkdownContext.Provider>
  </MarkdownSurface>
}
