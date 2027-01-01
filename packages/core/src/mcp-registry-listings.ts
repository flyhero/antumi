import type { McpListing } from './mcp-registry-entry'

// The servers the market lists before any search, by what one wants done: what anyone can use
// first, what takes a developer after. Each is its maker's own, by its registry name. How it runs
// comes from the registry; here is only what the registry does not say, or says wrongly. Whether
// one signs in by itself was checked against its authorization server (registration_endpoint): one
// that registers no clients is not listed, unless a key gets in. To add one: its maker must have
// published it, and a call to it must be answered.
export const MCP_LISTINGS: readonly McpListing[] = [
  { id: 'com.notion/mcp', category: 'work', name: 'notion', title: 'Notion', zh: '查找和编写 Notion 页面，更新数据库。', keywords: ['笔记', '文档'] },
  { id: 'io.github.yuque/yuque-mcp', category: 'work', name: 'yuque', title: '语雀 Yuque', zh: '搜索语雀知识库，阅读和编写文档。', keywords: ['yuque', '文档', '知识库'] },
  { id: 'app.linear/linear', category: 'work', name: 'linear', title: 'Linear', zh: '领任务、改状态、写进展，不用离开对话。', keywords: ['任务'] },
  { id: 'com.atlassian/atlassian-mcp-server', category: 'work', name: 'atlassian', title: 'Jira / Confluence', zh: '处理 Jira 任务，查写 Confluence 文档。', keywords: ['atlassian', '任务', '文档'] },
  { id: 'com.basecamp/mcp', category: 'work', name: 'basecamp', title: 'Basecamp', zh: '管理 Basecamp 的项目、待办、讨论和日程。', keywords: ['任务', '项目'] },
  { id: 'com.evernote/mcp', category: 'work', name: 'evernote', title: 'Evernote', zh: '搜索和编辑 Evernote 国际版里的笔记与任务。', keywords: ['印象笔记', '笔记'] },
  { id: 'ai.fireflies/fireflies', category: 'work', name: 'fireflies', title: 'Fireflies', zh: '搜索和总结 Fireflies 的会议记录，找出待办。', keywords: ['会议', '纪要', 'meeting'] },
  { id: 'ai.fathom.api/mcp', category: 'work', name: 'fathom', title: 'Fathom', zh: '查 Fathom 录下的会议：谁说了什么、定了什么。', keywords: ['会议', '纪要', 'meeting'] },

  { id: 'com.amplitude/mcp-server', category: 'product', name: 'amplitude', title: 'Amplitude', zh: '用大白话问 Amplitude 里的用户行为和转化数据。', keywords: ['分析', '产品', '数据'] },
  { id: 'com.productboard/productboard', category: 'product', name: 'productboard', title: 'Productboard', zh: '整理用户反馈，规划产品路线图。', keywords: ['产品', '需求', '路线图'] },
  { id: 'com.typeform/typeform', category: 'product', name: 'typeform', title: 'Typeform', zh: '制作问卷和表单，分析收到的回答。', keywords: ['问卷', '表单', '调研'] },
  { id: 'com.jotform/mcp', category: 'product', name: 'jotform', title: 'Jotform', zh: '创建和修改表单，查看提交的内容。', keywords: ['问卷', '表单'] },
  { id: 'io.github.antvis/mcp-server-chart', category: 'product', name: 'antv-chart', title: 'AntV 图表', zh: '把数据画成折线图、柱状图、流程图等几十种图表。', keywords: ['antv', 'chart', '可视化', '蚂蚁'] },

  { id: 'com.canva.mcp/mcp', category: 'create', name: 'canva', title: 'Canva', zh: '做海报、演示文稿和社媒配图，可导出。', keywords: ['可画', '海报', '设计', 'ppt'] },
  // Figma's remote server takes only the clients it has approved; its desktop app's takes any.
  { id: 'com.figma.mcp/mcp', category: 'create', name: 'figma', title: 'Figma', url: 'http://127.0.0.1:3845/mcp', zh: '照着 Figma 设计稿写界面。要先在 Figma 桌面版的 Dev Mode 里打开 MCP 服务。', keywords: ['设计稿'] },
  { id: 'com.whimsical/mcp', category: 'create', name: 'whimsical', title: 'Whimsical', zh: '画流程图、思维导图和线框图。', keywords: ['流程图', '思维导图', '原型'] },
  { id: 'co.mural/mural', category: 'create', name: 'mural', title: 'Mural', zh: '在 Mural 共享白板上整理想法、画图。', keywords: ['白板', '头脑风暴'] },
  { id: 'app.lucid.mcp/lucid', category: 'create', name: 'lucid', title: 'Lucid', zh: '画流程图和架构图，查找与整理已有的图。', keywords: ['流程图', '架构图', 'lucidchart'] },
  { id: 'io.github.klingai-dev/kling-ai-cn', category: 'create', name: 'kling', title: '可灵 AI', zh: '用可灵生成图片和视频，使用国内账号。', keywords: ['kling', '视频', '图片'] },
  { id: 'io.github.descriptinc/descript', category: 'create', name: 'descript', title: 'Descript', zh: '给视频和播客转文字、剪辑、去杂音。', keywords: ['视频', '播客', '剪辑'] },
  { id: 'com.heygen/hyperframes', category: 'create', name: 'hyperframes', title: 'HyperFrames', zh: '用对话做视频：加字幕、动效，导出 MP4。', keywords: ['heygen', '视频', '剪辑'] },
  { id: 'com.deepl/deepl', category: 'create', name: 'deepl', title: 'DeepL', zh: '翻译和润色文字。', keywords: ['翻译', 'translate'] },

  { id: 'com.buffer/mcp', category: 'growth', name: 'buffer', title: 'Buffer', zh: '写好社媒帖子并排期发布，查看效果。', keywords: ['社媒', '运营', '排期'] },
  { id: 'com.ahrefs/mcp', category: 'growth', name: 'ahrefs', title: 'Ahrefs', zh: '查关键词、外链和竞品的搜索表现。', keywords: ['seo', '关键词', '竞品'] },
  { id: 'com.activecampaign/mcp-server', category: 'growth', name: 'activecampaign', title: 'ActiveCampaign', zh: '管理联系人和邮件营销活动。', keywords: ['邮件', '营销'] },
  { id: 'com.bitly/mcp', category: 'growth', name: 'bitly', title: 'Bitly', zh: '生成短链接和二维码，看点击数据。', keywords: ['短链接', '二维码'] },
  { id: 'com.close/close-mcp', category: 'growth', name: 'close', title: 'Close', zh: '管理销售线索、跟进记录和成交进度。', keywords: ['crm', '销售', '客户'] },
  { id: 'com.pandadoc.mcp/mcp', category: 'growth', name: 'pandadoc', title: 'PandaDoc', zh: '起草报价单和合同，发出去签署并跟踪。', keywords: ['合同', '签署', '报价'] },

  { id: 'ai.parallel/search-mcp', category: 'research', name: 'parallel-search', title: 'Parallel Search', zh: '联网搜索，返回适合智能体阅读的摘录。', keywords: ['搜索'] },
  { id: 'ai.exa/exa', category: 'research', name: 'exa', title: 'Exa', zh: '按意思搜网页，也能读取网页正文。', keywords: ['搜索'] },
  { id: 'io.github.serpapi/serpapi-mcp', category: 'research', name: 'serpapi', title: 'SerpApi', zh: '取 Google、Bing 等搜索引擎的结果。需要填 API 密钥。', keywords: ['搜索', 'google', 'bing'] },
  { id: 'io.github.firecrawl/firecrawl-mcp-server', category: 'research', name: 'firecrawl', title: 'Firecrawl', zh: '把网页或整个网站抓成干净的文本。', keywords: ['爬虫', '抓取'] },
  { id: 'io.github.brightdata/brightdata-mcp', category: 'research', name: 'brightdata', title: 'Bright Data', zh: '搜索和抓取那些不好访问的网页。需要填 API 令牌。', keywords: ['爬虫', '抓取'] },

  // GitHub registers no clients by itself, so a token is the way in.
  { id: 'io.github.github/github-mcp-server', category: 'code', name: 'github', required: ['Authorization'], zh: '在 GitHub 上读代码、提 Issue、处理 PR 和工作流。需要填个人访问令牌。', keywords: ['代码托管'] },
  { id: 'com.gitlab/mcp', category: 'code', name: 'gitlab', title: 'GitLab', zh: '查 GitLab 项目，处理 Issue 和合并请求。', keywords: ['代码托管'] },
  { id: 'io.github.upstash/context7', category: 'code', name: 'context7', title: 'Context7', signIn: true, zh: '写代码前先查库的最新用法，少用过时的接口。', keywords: ['文档', 'docs'] },
  { id: 'io.github.algolia/algolia-docsearch', category: 'code', name: 'docsearch', title: 'DocSearch', zh: '一次搜遍众多开源项目的官方文档，附原文链接。', keywords: ['文档', 'docs', 'algolia'] },
  { id: 'com.smartbear/swagger-mcp', category: 'code', name: 'swagger', title: 'Swagger', signIn: true, zh: '读取和维护 Swagger 里的接口定义。', keywords: ['api', '接口', 'openapi'] },

  { id: 'io.github.microsoft/playwright-mcp', category: 'test', name: 'playwright', title: 'Playwright', zh: '让智能体自己开网页、点按钮、填表，验证页面能不能用。', keywords: ['浏览器', 'browser'] },
  { id: 'io.github.ChromeDevTools/chrome-devtools-mcp', category: 'test', name: 'chrome-devtools', title: 'Chrome DevTools', zh: '在 Chrome 里查网页问题：控制台报错、网络请求、性能。', keywords: ['浏览器', 'browser'] },
  { id: 'io.github.mobile-next/mobile-mcp', category: 'test', name: 'mobile', title: 'Mobile MCP', zh: '操作 iOS 和 Android 设备或模拟器：点击、滑动、输入、截图。', keywords: ['手机', '模拟器', 'android', 'ios'] },
  { id: 'io.github.browserstack/mcp-server', category: 'test', name: 'browserstack', title: 'BrowserStack', signIn: true, zh: '在真实的手机和浏览器上跑测试，查看失败原因。', keywords: ['真机', '兼容性'] },
  { id: 'io.github.getsentry/sentry-mcp', category: 'test', name: 'sentry', title: 'Sentry', zh: '把线上报错和堆栈拿来直接排查。', keywords: ['错误', '监控'] },
  { id: 'dev.pydantic/logfire', category: 'test', name: 'logfire', title: 'Pydantic Logfire', zh: '用 SQL 查调用链和指标，管理告警。', keywords: ['监控', '日志', 'python'] },
  { id: 'com.newrelic/mcp-server', category: 'test', name: 'newrelic', title: 'New Relic', signIn: true, zh: '查应用的指标、日志和调用链。', keywords: ['监控', '日志'] },

  { id: 'io.github.TencentCloudBase/cloudbase-mcp', category: 'infra', name: 'cloudbase', title: '腾讯云 CloudBase', zh: '在腾讯云开发上部署云函数、数据库和静态网站。', keywords: ['云开发', '小程序'] },
  { id: 'com.vercel/vercel-mcp', category: 'infra', name: 'vercel', title: 'Vercel', zh: '看部署为什么失败，查 Vercel 项目和日志。', keywords: ['部署', '前端'] },
  { id: 'com.digitalocean/mcp', category: 'infra', name: 'digitalocean', title: 'DigitalOcean', zh: '部署和排查 DigitalOcean 上的应用与服务器。', keywords: ['服务器', '部署'] },
  { id: 'com.supabase/mcp', category: 'infra', name: 'supabase', title: 'Supabase', zh: '管理 Supabase 项目：建表、查数据、看日志。', keywords: ['数据库', 'postgres'] },
  { id: 'io.github.mongodb-js/mongodb-mcp-server', category: 'infra', name: 'mongodb', title: 'MongoDB', zh: '查 MongoDB 的集合和数据，管理 Atlas 集群。', keywords: ['数据库'] },
  { id: 'io.github.redis/mcp-redis', category: 'infra', name: 'redis', title: 'Redis', env: [{ key: 'REDIS_HOST', description: '127.0.0.1', plain: true }, { key: 'REDIS_PWD', description: '', optional: true }], zh: '读写和搜索 Redis 里的数据。', keywords: ['缓存', '数据库'] }
]
