import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BackendAutostartRows } from './BackendAutostartSettings'

type Rows = ComponentProps<typeof BackendAutostartRows>
const on = { supported: true, enabled: true, lingering: true, user: 'dev' }
const off = { ...on, enabled: false }
const render = (props: Partial<Rows>) => renderToStaticMarkup(createElement(BackendAutostartRows, { status: off, onChange: () => {}, ...props }))

describe('backend autostart settings', () => {
  it('says what turning it on puts on the server', () => {
    const html = render({ status: { ...off, lingering: false } })
    expect(html).toContain('随服务器启动')
    expect(html).toContain('systemd 服务')
    expect(html).not.toContain('loginctl')
  })

  it('cannot be turned on where the server has no systemd', () => {
    const html = render({ status: { ...off, supported: false } })
    expect(html).toContain('只支持使用 systemd 的 Linux 服务器')
    expect(html).toContain('disabled')
  })

  it('names the user an administrator has to allow', () => {
    expect(render({ problem: 'denied' })).toContain('<code>sudo loginctl enable-linger dev</code>')
  })

  it('says when the server no longer allows it', () => {
    expect(render({ status: on })).not.toContain('不再允许')
    expect(render({ status: { ...on, lingering: false } })).toContain('不再允许')
  })

  it('says what turning it off leaves, and how to withdraw it', () => {
    expect(render({ turnedOff: true })).toContain('<code>loginctl disable-linger</code>')
  })
})
