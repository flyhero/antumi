import { afterEach, expect, it } from 'vitest'
import { setLocale } from './i18n'
import { memoryChipText, otherPluginName } from './plugin-name'

afterEach(() => setLocale('zh-CN'))

it('names a memory reference for its store, with the title the store gave it', () => {
  const plugin = { memory: { label: '记忆', translations: { en: { label: 'Mem0' } } } }
  expect(memoryChipText('记忆', plugin)).toBe('记忆库 记忆')
  expect(memoryChipText('3 条记忆', plugin)).toBe('记忆库 记忆：3 条记忆')
  // Its plugin is gone: what the reference itself carries.
  expect(memoryChipText('Mem0', undefined)).toBe('记忆库 Mem0')
  setLocale('en')
  expect(memoryChipText('记忆', plugin)).toBe('Memory Mem0')
})

it('tells a plugin of the same name apart by its id', () => {
  const plugin = (id: string, name: string) => ({ id, name, sources: [], pages: [] })
  expect(otherPluginName(plugin('antumi.mem0', 'Mem0'), plugin('acme.mem0', 'Mem0'))).toBe('Mem0（antumi.mem0）')
  expect(otherPluginName(plugin('antumi.mem0', 'Mem0'), plugin('acme.notes', 'Notes'))).toBe('Mem0')
})
