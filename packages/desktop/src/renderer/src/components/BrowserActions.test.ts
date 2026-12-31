import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from '../test-host'
import { ElementComment } from './BrowserActions'

describe('ElementComment', () => {
  it('asks for the comment in the panel, naming the element it is for', () => {
    const html = renderToStaticMarkup(createElement(ElementComment, { name: 'button.buy · <b>Buy</b>', onDone: () => {} }))
    expect(html).toContain('button.buy · &lt;b&gt;Buy&lt;/b&gt;')
    expect(html).toContain('<input')
    // It is drawn inside the address bar's form.
    expect(html).not.toContain('<form')
    expect(html).not.toContain('type="submit"')
  })
})
