import type { AgentDescriptor } from './agent-descriptor'

// 联通元景数字员工 (UniWork) 自带一份 Hermes Agent 运行时，放在它的安装目录里
// （…\resources\agent-payload\bin\hermes.exe），说的还是 `hermes acp`，所以模式和能力沿用
// Hermes Agent 的：没有规划模式、没有全部放行，危险命令始终会询问。PATH 上 UniWork 写的
// `hermes` 是它的桌面技能 CLI（一个 PowerShell 脚本），不是这份运行时。
export const uniwork: AgentDescriptor = {
  translations: { en: {
    label: 'China Unicom Yuanjing Digital Employee',
    modes: {
      ask: { label: 'Default', description: 'Asks before edits and dangerous commands' },
      acceptEdits: { label: 'Accept Edits', description: 'Workspace and temp-dir edits are auto-allowed; sensitive paths still ask' },
      auto: { label: "Don't Ask", description: 'File edits auto-allowed for this session; sensitive paths and dangerous commands still ask' }
    },
    environment: {
      role: 'Runs the Hermes runtime that UniWork (China Unicom Yuanjing Digital Employee) ships, with `hermes acp` in chat, on the providers configured in UniWork.',
      install: 'Install UniWork (China Unicom Yuanjing Digital Employee): its Hermes runtime is found automatically',
      signIn: 'Configure the model provider and models in UniWork, or in its Hermes runtime (`hermes model`)',
      outdated: { status: 'Requires the Hermes runtime ≥0.23', hint: ', version 0.23 or later' }
    },
    usageWhere: 'Check the provider console the runtime runs on'
  } },
  label: '联通元景数字员工',
  shortLabel: '元景数字员工',
  cli: 'hermes',
  setup: 'account',
  modes: {
    ask: { label: '默认', description: '编辑前与危险命令前询问' },
    acceptEdits: { label: '自动接受编辑', description: '工作区与临时目录的编辑自动放行，敏感路径仍询问' },
    auto: { label: '不询问', description: '本会话文件编辑自动放行，敏感路径与危险命令仍询问' }
  },
  startModes: ['ask', 'acceptEdits', 'auto'],
  defaultStartMode: 'ask',
  discussionMode: 'ask',
  readOnlyMode: 'ask',
  unattendedModes: ['auto'],
  capabilities: { keepsOwnMemory: true, readOnly: false, unattended: true, bypass: false, autoMode: true, pathMentions: false, optionsWhileBusy: false, skills: false, userMcp: true, modelProviders: [], accounts: false },
  environment: {
    role: '聊天界面以 UniWork（联通元景数字员工）自带的 Hermes 运行时（hermes acp）运行它；使用在 UniWork 里配置的模型服务商和模型。',
    install: '安装 UniWork（联通元景数字员工）即可，它自带的 Hermes 运行时会自动找到',
    signIn: '在 UniWork 里配置模型服务商和模型，或在它的 Hermes 运行时里运行 hermes model',
    outdated: { status: '需要 Hermes 运行时 ≥0.23', hint: '，并使用 0.23 以上版本' }
  },
  usageWhere: '在它运行的模型服务商控制台查看'
}
