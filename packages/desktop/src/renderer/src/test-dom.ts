import { vi } from 'vitest'

// Just enough of a DOM for React's real reconciler and effects to run in Vitest's node runtime, for
// tests of what is drawn again as a store changes. Import it before anything that imports react-dom.

export class FakeNode {
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  constructor(readonly nodeType: number, readonly nodeName: string, public ownerDocument: FakeDocument | null, public nodeValue: string | null = null) {}
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? []
    return siblings[siblings.indexOf(this) + 1] ?? null
  }
  appendChild<T extends FakeNode>(child: T): T { return this.insertBefore(child, null) }
  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    child.parentNode?.removeChild(child)
    const index = before ? this.childNodes.indexOf(before) : -1
    if (index >= 0) this.childNodes.splice(index, 0, child)
    else this.childNodes.push(child)
    child.parentNode = this
    return child
  }
  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }
  remove() { this.parentNode?.removeChild(this) }
  replaceChildren(...children: FakeNode[]) {
    this.childNodes = []
    for (const child of children) this.appendChild(child)
  }
  contains(other: unknown): boolean { return other === this || this.childNodes.some((child) => child.contains(other)) }
  addEventListener() {}
  removeEventListener() {}
  get textContent(): string { return this.nodeType === 3 ? this.nodeValue ?? '' : this.childNodes.map((child) => child.textContent).join('') }
  set textContent(value: string) {
    if (this.nodeType === 3) this.nodeValue = value
    else this.childNodes = value && this.ownerDocument ? [this.ownerDocument.createTextNode(value)] : []
  }
  get data(): string { return this.nodeValue ?? '' }
  set data(value: string) { this.nodeValue = value }
}

export class FakeElement extends FakeNode {
  namespaceURI = 'http://www.w3.org/1999/xhtml'
  style = { setProperty() {}, removeProperty() {} }
  className = ''
  dataset: Record<string, string> = {}
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false }
  readonly attributes = new Map<string, string>()
  constructor(tag: string, doc: FakeDocument) { super(1, tag.toUpperCase(), doc) }
  get tagName(): string { return this.nodeName }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)) }
  removeAttribute(name: string) { this.attributes.delete(name) }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  querySelector(): null { return null }
  querySelectorAll(): never[] { return [] }
  closest(): null { return null }
  matches(): boolean { return false }
  focus() {}
  blur() {}
  scrollTo() {}
  getContext() { return null }
  showModal() {}
  close() {}
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 } }
}

export class FakeDocument extends FakeNode {
  documentElement: FakeElement
  body: FakeElement
  defaultView: unknown
  activeElement = null
  hidden = false
  constructor() {
    super(9, '#document', null)
    this.ownerDocument = this
    this.documentElement = new FakeElement('html', this)
    this.body = new FakeElement('body', this)
    this.appendChild(this.documentElement)
    this.documentElement.appendChild(this.body)
  }
  createElement(tag: string) { return new FakeElement(tag, this) }
  createElementNS(_namespace: string, tag: string) { return new FakeElement(tag, this) }
  createTextNode(text: string) { return new FakeNode(3, '#text', this, text) }
  createComment(text: string) { return new FakeNode(8, '#comment', this, text) }
  querySelector(): null { return null }
  querySelectorAll(): never[] { return [] }
  hasFocus() { return false }
}

class FakeIFrameElement extends FakeElement {}
class FakeTextAreaElement extends FakeElement {}
class Observer { observe() {} unobserve() {} disconnect() {} }

export const testDocument = new FakeDocument()
const frame = (run: () => void) => setTimeout(run, 0)
const window = {
  document: testDocument, innerWidth: 1280, innerHeight: 820, devicePixelRatio: 1,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {}, removeEventListener() {}, getSelection: () => null,
  requestAnimationFrame: frame, cancelAnimationFrame: clearTimeout, setTimeout, clearTimeout, setInterval, clearInterval,
  HTMLElement: FakeElement, HTMLIFrameElement: FakeIFrameElement, Element: FakeElement, Node: FakeNode
}
testDocument.defaultView = window
for (const [name, value] of Object.entries({
  IS_REACT_ACT_ENVIRONMENT: true, window, document: testDocument, navigator: { userAgent: 'Mac', platform: 'MacIntel', clipboard: {} },
  HTMLElement: FakeElement, HTMLIFrameElement: FakeIFrameElement, HTMLTextAreaElement: FakeTextAreaElement, Element: FakeElement, Node: FakeNode,
  getComputedStyle: () => ({ colorScheme: 'light' }),
  ResizeObserver: Observer, IntersectionObserver: Observer, MutationObserver: Observer, requestAnimationFrame: frame, cancelAnimationFrame: clearTimeout
})) vi.stubGlobal(name, value)

export function elements(under: FakeNode, wanted: (element: FakeElement) => boolean): FakeElement[] {
  return under.childNodes.flatMap((child) => [...(child instanceof FakeElement && wanted(child) ? [child] : []), ...elements(child, wanted)])
}

// What React last gave an element, for calling its handlers: no event reaches this DOM.
export function handler(element: FakeElement, name: string): (event: unknown) => void {
  const key = Object.keys(element).find((each) => each.startsWith('__reactProps$'))
  const props: unknown = key ? Reflect.get(element, key) : undefined
  const run: unknown = typeof props === 'object' && props !== null ? Reflect.get(props, name) : undefined
  if (typeof run !== 'function') throw new Error(`no ${name} on <${element.nodeName}>`)
  return (event) => { run(event) }
}

// A place to draw into, typed as React asks for it.
export function container(): { node: FakeElement; element: Element } {
  const node = testDocument.createElement('div')
  testDocument.body.appendChild(node)
  if (!(node instanceof Element)) throw new Error('the test DOM is not in place')
  return { node, element: node }
}
