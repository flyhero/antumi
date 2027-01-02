import { channelPlatform, type ChannelPlatform, type ChannelTaskStage } from '@antumi/protocol'

// What core itself says on a chat platform: a refusal, a failure, a note on an answer, a task's
// progress. The agent's own words are never touched here.

type ImagesRefused = { alone: string; note: string }

const zh = {
  // With the IDs the allow list takes, which a platform such as Feishu shows its people nowhere else.
  noAccess: (user: string, place: string | null) => `你没有向我提问的权限。要开通，把你的 ID \`${user}\`${place ? ` 和这里的 ID \`${place}\`` : ''} 发给我的主人。`,
  quotaUser: '你今天的提问次数用完了，明天再来。',
  quotaTotal: '今天的提问次数已经用完了，明天再来。',
  empty: '没有收到问题内容，请 @ 我并写上要问的事。',
  otherFiles: '只支持图片，其他文件请贴文字。',
  failed: '现在答不了，请稍后再试。',
  timeout: '这个问题查太久了，换个更具体的问法试试。',
  // An open conversation's agent waits on an approval only the owner may give, in Antumi.
  ownerWaits: '这一步需要主人确认，已经通知主人，确认后会继续。',
  ownerTimeout: '等主人确认超时了，这次没有做完。',
  // The same to the owner, asking there themselves.
  youConfirm: '这一步要你在 Antumi 里确认，确认后会继续。',
  youTimedOut: '等你在 Antumi 里确认超时了，这次没有做完。',
  paired: '已认出你是主人，现在可以直接私聊我提问。',
  pairingWrong: '配对码不对，请核对 Antumi 里显示的 6 位数字再发一次。',
  pairingSpent: '配对码输错太多次，已经作废，请在 Antumi 里重新生成。',
  restarted: '我刚才重启了，这个问题没答完，请再问一次。',
  noAnswer: '没有查到可以回答的内容。',
  redactedNote: '（回答里有疑似密钥的内容，已隐藏）',
  hidden: '[已隐藏]',
  tooLong: '（回答过长，已截断）',
  imagesSkipped: (kept: number) => `只看了 ${kept} 张图片，其余的太大、太多或不是支持的格式。`,
  imagesLost: (lost: number) => `有 ${lost} 张图片没读到。`,
  // What an agent refuses a message for its images with: said of one with no words, and noted on an
  // answer to the words alone.
  imagesUnsupported: { alone: '当前模型无法处理这张图片，请补充文字说明。', note: '这个模型看不了图片，只回答了文字部分。' } satisfies ImagesRefused,
  imagesTooLarge: { alone: '图片太大，请压缩后重发。', note: '图片太大，只回答了文字部分。' } satisfies ImagesRefused,
  // Asked of the agent for a message of pictures alone.
  lookAtImages: '请看图片。',
  // Antumi's, said outright: the platform may have tasks of its own.
  task: (stage: ChannelTaskStage, id: string, title: string) => `${STAGES_ZH[stage]}：Antumi 任务 #${id} ${title}`,
  pullRequests: (links: string) => `PR：${links}`
}

const STAGES_ZH: Record<ChannelTaskStage, string> = {
  created: '已收下', start: '已开始执行', rework: '已开始返工', review: '已提交验收', done: '已完成', closed: '主人已关闭这个任务', abandoned: '主人取消了这个任务'
}

export type ChannelTexts = typeof zh

const en: ChannelTexts = {
  noAccess: (user, place) => `You don't have access to ask me questions. To get it, send your ID \`${user}\`${place ? ` and this channel's ID \`${place}\`` : ''} to my owner.`,
  quotaUser: "You've used up your questions for today. Try again tomorrow.",
  quotaTotal: "Today's questions are used up. Try again tomorrow.",
  empty: "I didn't get a question. Mention me and write what you want to ask.",
  otherFiles: 'I can only read images. Paste the text of other files instead.',
  failed: "I can't answer right now. Please try again later.",
  timeout: 'This took too long to look into. Try asking something more specific.',
  ownerWaits: "This step needs my owner's approval. They've been notified, and I'll go on once they approve.",
  ownerTimeout: "My owner's approval didn't come in time, so this wasn't finished.",
  youConfirm: "This step needs your approval in Antumi. I'll go on once you approve.",
  youTimedOut: "Your approval in Antumi didn't come in time, so this wasn't finished.",
  paired: "You're now recognized as my owner and can ask me questions here directly.",
  pairingWrong: "That pairing code isn't right. Check the 6 digits shown in Antumi and send them again.",
  pairingSpent: 'Too many wrong tries, so that pairing code no longer works. Generate a new one in Antumi.',
  restarted: "I was restarted before I could finish answering. Please ask again.",
  noAnswer: "I didn't find anything to answer with.",
  redactedNote: '(Parts of this answer looked like secrets and were hidden.)',
  hidden: '[hidden]',
  tooLong: '(This answer was too long and has been cut.)',
  imagesSkipped: (kept) => `I only looked at ${kept} of the images. The others were too large, too many or not in a supported format.`,
  imagesLost: (lost) => `${lost} ${lost === 1 ? "image couldn't" : "images couldn't"} be read.`,
  imagesUnsupported: { alone: "The current model can't read this image. Please describe it in text.", note: "This model can't read images, so I only answered the text." },
  imagesTooLarge: { alone: 'The image is too large. Please send a smaller one.', note: 'The image is too large, so I only answered the text.' },
  lookAtImages: 'Please look at the image.',
  task: (stage, id, title) => `${STAGES_EN[stage]}: Antumi task #${id} ${title}`,
  pullRequests: (links) => `PR: ${links}`
}

const STAGES_EN: Record<ChannelTaskStage, string> = {
  created: 'Received', start: 'Started', rework: 'Rework started', review: 'Submitted for review', done: 'Done', closed: 'Closed by my owner', abandoned: 'Cancelled by my owner'
}

export const CHANNEL_TEXTS = { zh, en }

// Chinese characters with no kana or hangul beside them, which Japanese and Korean would have.
const inChinese = (words: string) => /\p{Script=Han}/u.test(words) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(words)

// words: what the asker wrote, where there is something. Only a platform marked english is
// answered in English, and there someone who writes Chinese still gets Chinese.
export function channelTexts(platform: ChannelPlatform, words = ''): ChannelTexts {
  return channelPlatform(platform).english && !inChinese(words) ? en : zh
}
