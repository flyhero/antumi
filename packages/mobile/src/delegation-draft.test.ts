import { expect, it } from 'vitest'
import { extraModes, gitProjectPaths, retryableDispatch, targetCanReceiveTask, writableProjects } from './delegation-draft'

it('keeps one reference for an identical dispatch after a response is lost', () => {
  let n = 0
  const withRef = retryableDispatch(() => `ref-${++n}`)
  const input = { profileId: 'build', instruction: 'Edit the tests' }
  expect(withRef('agent', input).ref).toBe('ref-1')
  expect(withRef('agent', { ...input }).ref).toBe('ref-1')
  expect(withRef('agent', { ...input, instruction: 'Review the tests' }).ref).toBe('ref-2')
  expect(withRef('agent', input).ref).toBe('ref-1')
})

it('does not offer any mode wider than the caller’s current mode', () => {
  expect(extraModes('ask')).toEqual(['ask'])
  expect(extraModes('acceptEdits')).toEqual(['ask', 'acceptEdits'])
  expect(extraModes('readOnly')).toEqual([])
})

it('keeps a project the computer could not answer for, and drops only a definite no', () => {
  expect(gitProjectPaths(['/git', '/plain', '/unknown'], [true, false, null])).toEqual(['/git', '/unknown'])
})

it('offers writable projects only and excludes read-only saved targets from task dispatch', () => {
  expect(writableProjects({ projectPaths: ['/app', '/docs'], referencePaths: ['/docs'] })).toEqual(['/app'])
  expect(targetCanReceiveTask({ capability: 'readOnly' })).toBe(false)
  expect(targetCanReceiveTask({ capability: 'develop' })).toBe(true)
  expect(targetCanReceiveTask({ capability: null })).toBe(true)
})
