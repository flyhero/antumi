import { describe, expect, it } from 'vitest'
import { CHANNEL_PLATFORMS } from '@antumi/protocol'
import { CHANNEL_TEXTS, channelTexts } from './channel-texts'

describe('channelTexts', () => {
  it('is English on Discord alone, whatever is asked elsewhere', () => {
    expect(CHANNEL_PLATFORMS.filter((platform) => channelTexts(platform, 'where is login?') === CHANNEL_TEXTS.en)).toEqual(['discord'])
  })

  it('follows an asker who writes Chinese', () => {
    expect(channelTexts('discord')).toBe(CHANNEL_TEXTS.en)
    expect(channelTexts('discord', 'login 在哪？')).toBe(CHANNEL_TEXTS.zh)
    expect(channelTexts('discord', 'ログイン処理はどこ')).toBe(CHANNEL_TEXTS.en)
    expect(channelTexts('discord', '로그인 處理')).toBe(CHANNEL_TEXTS.en)
  })
})
