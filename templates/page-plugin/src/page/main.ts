import { connect, pickText, type PageHost } from '@antumi/plugin-sdk/page'
import type { TaskRow, TaskRows } from '../task-row.js'
import { FILTERS, filterFrom, statusLabel, visibleRows } from './board.js'

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  // Titles are other people's words: always textContent, never innerHTML.
  node.textContent = text
  return node
}

function start(host: PageHost, root: HTMLElement): void {
  const text = (zh: string, en: string) => pickText({ 'zh-CN': zh, en }, host.locale)
  let filter = filterFrom(host.state)
  let data: TaskRows | undefined
  let failure = ''
  let latest = 0

  const heading = element('h1', 'title', text('任务一览', 'Task list'))
  const filters = element('div', 'filters')
  const content = element('div', 'content')
  document.documentElement.lang = host.locale
  root.replaceChildren(heading, filters, content)

  const buttons = FILTERS.map((value) => {
    const button = element('button', 'filter')
    button.type = 'button'
    button.addEventListener('click', () => {
      filter = value
      host.setState({ filter })
      draw()
    })
    filters.append(button)
    return { value, button }
  })

  function drawRow(row: TaskRow): HTMLElement {
    const item = element('li', 'row')
    const main = element('div', 'main')
    main.append(element('div', 'name', row.title), element('div', 'projects', row.projects.join(' · ')))
    item.append(main)
    if (row.awaitingInput) item.append(element('span', 'tag waiting', text('等你处理', 'Waiting for you')))
    item.append(element('span', 'tag', statusLabel(row.status, host.locale)))
    return item
  }

  function draw(): void {
    const all = data?.rows ?? []
    for (const { value, button } of buttons) {
      button.textContent = `${statusLabel(value, host.locale)} ${visibleRows(all, value).length}`
      button.setAttribute('aria-pressed', String(value === filter))
    }
    const parts: HTMLElement[] = []
    if (failure) {
      const retry = element('button', 'filter', text('重试', 'Retry'))
      retry.type = 'button'
      retry.addEventListener('click', () => void refresh())
      const notice = element('p', 'notice', `${text('读取失败：', 'Could not load: ')}${failure} `)
      notice.setAttribute('role', 'alert')
      notice.append(retry)
      parts.push(notice)
    }
    const rows = visibleRows(all, filter)
    if (rows.length > 0) {
      const list = element('ul', 'list')
      list.append(...rows.map(drawRow))
      parts.push(list)
    } else if (data) parts.push(element('p', 'notice', text('没有任务。', 'No tasks.')))
    else if (!failure) parts.push(element('p', 'notice', text('正在读取…', 'Loading…')))
    if (data && data.total > all.length) parts.push(element('p', 'notice', text(`共 ${data.total} 个，这里是其中 ${all.length} 个。`, `${all.length} of ${data.total} tasks.`)))
    content.replaceChildren(...parts)
  }

  async function refresh(): Promise<void> {
    const mine = ++latest
    let next: TaskRows | undefined
    let problem = ''
    try { next = await host.call<TaskRows>('list') } catch (error) { problem = error instanceof Error ? error.message : String(error) }
    // A slower, older answer must not replace a newer one.
    if (mine !== latest) return
    data = next ?? data
    failure = problem
    draw()
  }

  // Events come in batches and each refresh starts a process: one refresh for the lot.
  let timer: ReturnType<typeof setTimeout> | undefined
  const refreshSoon = () => {
    clearTimeout(timer)
    timer = setTimeout(() => void refresh(), 300)
  }
  host.on('task.created', refreshSoon)
  host.on('task.deleted', refreshSoon)
  host.on('task.statusChanged', refreshSoon)
  // No events reach a page that is not on screen, so catch up when it returns.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshSoon() })

  draw()
  void refresh()
}

const root = document.getElementById('app')
if (root) connect().then((host) => start(host, root), (error: unknown) => { root.textContent = error instanceof Error ? error.message : String(error) })
