import { describe, expect, it } from 'vitest'
import { phoneTaskRepos, refusePhoneCallerMessage, refusePhoneDelegationRead, refusePhoneSquad } from './mobile-task-rules'

describe('what a phone may put into a task', () => {
  it('keeps a project the task already works in, and resolves the rest through the phone\'s folders', async () => {
    const asked: string[] = []
    const resolve = async (folder: string) => {
      asked.push(folder)
      return `/shared${folder}`
    }
    await expect(phoneTaskRepos({ mobile: true, current: ['/work/app'], wanted: ['/work/app', '/other'], resolve })).resolves.toEqual(['/work/app', '/shared/other'])
    expect(asked).toEqual(['/other'])
  })

  it('leaves a computer\'s projects alone', async () => {
    const resolve = async () => {
      throw new Error('unexpected')
    }
    await expect(phoneTaskRepos({ mobile: false, current: [], wanted: ['/any'], resolve })).resolves.toEqual(['/any'])
    await expect(phoneTaskRepos({ mobile: true, current: [], wanted: undefined, resolve })).resolves.toBeUndefined()
  })

  it('refuses a phone what only the computer does', () => {
    expect(() => refusePhoneDelegationRead({ mobile: true, read: true })).toThrow(expect.objectContaining({ reason: 'mobile-not-allowed' }))
    expect(() => refusePhoneDelegationRead({ mobile: true, read: undefined })).not.toThrow()
    expect(() => refusePhoneDelegationRead({ mobile: false, read: true })).not.toThrow()
    expect(() => refusePhoneCallerMessage({ mobile: true, by: 'caller' })).toThrow(expect.objectContaining({ reason: 'mobile-not-allowed' }))
    expect(() => refusePhoneCallerMessage({ mobile: true, by: undefined })).toThrow(expect.objectContaining({ reason: 'mobile-not-allowed' }))
    expect(() => refusePhoneCallerMessage({ mobile: true, by: 'user' })).not.toThrow()
    expect(() => refusePhoneCallerMessage({ mobile: false, by: 'caller' })).not.toThrow()
    expect(() => refusePhoneSquad({ mobile: true, squadId: 'x' })).toThrow(expect.objectContaining({ reason: 'mobile-not-allowed' }))
    expect(() => refusePhoneSquad({ mobile: true, squadId: null })).not.toThrow()
    expect(() => refusePhoneSquad({ mobile: false, squadId: 'x' })).not.toThrow()
  })
})
