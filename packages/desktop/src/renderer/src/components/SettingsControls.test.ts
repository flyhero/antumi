import { beforeEach, expect, it, vi } from 'vitest'
import { Segmented } from './SettingsControls'

// Run the handlers with controlled props: the parent never echoes a change during a drag.
const hooks = vi.hoisted(() => ({ state: new Map<number, unknown>(), cursor: 0, capture: vi.fn() }))
vi.mock('react', async (load) => ({
  ...await load<typeof import('react')>(),
  useRef: () => ({ current: { setPointerCapture: hooks.capture } }),
  useLayoutEffect: () => {},
  useState: (initial: unknown) => {
    const key = hooks.cursor++
    return [hooks.state.get(key) ?? initial, (next: unknown) => hooks.state.set(key, next)]
  }
}))

const options = ['low', 'medium', 'high'].map((value) => ({ value, label: value }))
const onChange = vi.fn()
const buttons = ([[0, 0, 40], [42, 0, 120], [0, 26, 120]] as const).map(([left, top, right]) => ({
  getBoundingClientRect: () => ({ left, top, right, bottom: top + 24 }),
  focus: vi.fn()
}))
function pointer(clientX: number, clientY = 10, pointerId = 1) {
  return { pointerId, clientX, clientY, button: 0, isPrimary: true, currentTarget: { querySelectorAll: () => buttons } }
}
function render(slide = true, disabled = false) {
  hooks.cursor = 0
  const { props } = Segmented({ labelId: 'effort', options, value: 'low', onChange, slide, disabled })
  return { group: props, radio: (index: number) => props.children[1][index].props }
}

beforeEach(() => {
  vi.clearAllMocks()
  hooks.state.clear()
})

it('previews across unequal and wrapped segments, committing only the release position', () => {
  render().radio(0).onPointerDown(pointer(10))
  expect(hooks.capture).toHaveBeenCalledWith(1)
  render().group.onPointerMove(pointer(45))
  expect(render().radio(1)['aria-checked']).toBe(true)
  render().group.onPointerMove(pointer(10, 30))
  expect(render().radio(2)['aria-checked']).toBe(true)
  render().group.onPointerUp(pointer(10, 30, 2))
  expect(onChange).not.toHaveBeenCalled()
  render().group.onPointerUp(pointer(150))
  expect(onChange.mock.calls).toEqual([['medium']])
  expect(buttons[1]?.focus).toHaveBeenCalledOnce()
})

it.each(['onPointerCancel', 'onLostPointerCapture'])('discards the preview on %s', (cancel) => {
  render().radio(1).onPointerDown(pointer(65))
  render().group[cancel](pointer(65))
  expect(render().radio(0)['aria-checked']).toBe(true)
  render().group.onPointerUp(pointer(65))
  expect(onChange).not.toHaveBeenCalled()
})

it('leaves ordinary and disabled controls alone and skips a drag back to the current choice', () => {
  render(false).radio(1).onPointerDown(pointer(65))
  render(true, true).radio(1).onPointerDown(pointer(65))
  expect(hooks.capture).not.toHaveBeenCalled()
  render().radio(1).onPointerDown(pointer(65))
  render().group.onPointerUp(pointer(10))
  expect(onChange).not.toHaveBeenCalled()
})

it('takes a click on the choice already shown, but not a drag away and back', () => {
  render().radio(0).onPointerDown(pointer(10))
  render().group.onPointerUp(pointer(12))
  expect(onChange.mock.calls).toEqual([['low']])
  render().radio(0).onPointerDown(pointer(10))
  render().group.onPointerMove(pointer(65))
  render().group.onPointerMove(pointer(10))
  render().group.onPointerUp(pointer(10))
  expect(onChange).toHaveBeenCalledOnce()
})
