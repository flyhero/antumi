import { readdirSync } from 'node:fs'
import { expect, it } from 'vitest'
import { mcpInitial, mcpMark } from './mcp-marks'

const http = (url: string) => mcpMark({ type: 'http', url })
const npx = (...args: string[]) => mcpMark({ type: 'stdio', args })

it('knows a listed server by what it runs, however it was added', () => {
  expect(http('https://mcp.notion.com/mcp/')).toMatch(/svg/)
  expect(npx('-y', '@playwright/mcp@latest')).toMatch(/svg/)
  expect(npx('-y', '@playwright/mcp@latest')).not.toBe(http('https://mcp.notion.com/mcp/'))
})

it('gives no mark to what only looks like a listed server', () => {
  expect(http('https://mcp.notion.com.example.com/mcp')).toBeNull()
  expect(npx('-y', '@playwright/mcp-plus@1.0.0')).toBeNull()
})

it('bundles a picture for each mark and none besides', async () => {
  const source = await import('./mcp-marks?raw')
  const named = [...String(source.default).matchAll(/^  '[^']+': '([^']+)'/gm)].map((match) => match[1]).sort()
  expect(readdirSync(new URL('./assets/mcp', import.meta.url)).map((file) => file.replace(/\.\w+$/, '')).sort()).toEqual(named)
})

it('falls back to the first letter', () => {
  expect(mcpInitial('@acme tools')).toBe('A')
  expect(mcpInitial('可灵 AI')).toBe('可')
})
