// The marks of the servers Antumi lists, by where each runs: a remote's address or a package's name.
// A server the user added by hand gets its mark the same way. Each mark is its owner's trademark,
// drawn as its owner does. They come from Simple Icons (CC0), LobeHub's icon set (MIT) and the
// makers' own sites and GitHub accounts. Bundled, so showing one asks no other server for anything.
const MARKS: Record<string, string> = {
  'https://api.fireflies.ai/mcp': 'fireflies',
  'https://api.fathom.ai/mcp': 'fathom',
  'https://mcp.amplitude.com/mcp': 'amplitude',
  'https://mcp.productboard.com': 'productboard',
  'https://api.typeform.com/mcp': 'typeform',
  'https://mcp.jotform.com': 'jotform',
  'https://mcp.whimsical.com/mcp': 'whimsical',
  'https://mcp-canvas.mural.co/mcp': 'mural',
  'https://mcp.canva.com/mcp': 'canva',
  'https://api.descript.com/v2/mcp': 'descript',
  'https://mcp.buffer.com/mcp': 'buffer',
  'https://api.ahrefs.com/mcp/mcp': 'ahrefs',
  'https://mcp.app-us1.com/mcp': 'activecampaign',
  'https://api-ssl.bitly.com/v4/mcp': 'bitly',
  'https://mcp.close.com/mcp': 'close',
  'https://mcp.pandadoc.com/v1/mcp': 'pandadoc',
  'https://api.githubcopilot.com/mcp': 'github',
  'https://gitlab.com/api/v4/mcp': 'gitlab',
  'https://mcp.context7.com/mcp': 'context7',
  'https://docsearch-mcp.algolia.com/mcp': 'algolia',
  'https://swagger.mcp.smartbear.com/mcp': 'swagger',
  '@mobilenext/mobile-mcp': 'mobile-next',
  'chrome-devtools-mcp': 'googlechrome',
  '@playwright/mcp': 'playwright',
  'https://mcp.browserstack.com/mcp': 'browserstack',
  'https://mcp.sentry.dev/mcp': 'sentry',
  'https://logfire-us.pydantic.dev/mcp': 'pydantic',
  'https://mcp.newrelic.com/mcp': 'newrelic',
  '@cloudbase/cloudbase-mcp': 'cloudbase',
  'https://mcp.digitalocean.com/mcp': 'digitalocean',
  'https://mcp.vercel.com': 'vercel',
  'redis-mcp-server': 'redis',
  'mongodb-mcp-server': 'mongodb',
  'https://mcp.supabase.com/mcp': 'supabase',
  'yuque-mcp': 'yuque',
  'https://mcp.linear.app/mcp': 'linear',
  'https://mcp.notion.com/mcp': 'notion',
  'https://mcp.atlassian.com/v2/mcp': 'atlassian',
  'https://mcp.basecamp.com/mcp': 'basecamp',
  'https://mcp.evernote.com/mcp': 'evernote',
  '@antv/mcp-server-chart': 'antv',
  'http://127.0.0.1:3845/mcp': 'figma',
  'https://mcp.lucid.app/mcp': 'lucid',
  'https://klingai.com/mcp/plugin': 'kling',
  'https://mcp.heygen.com/mcp/hyperframes': 'heygen',
  'https://mcp.deepl.com/v1/mcp': 'deepl',
  'https://search-mcp.parallel.ai/mcp': 'parallel',
  'https://mcp.exa.ai/mcp': 'exa',
  'https://mcp.serpapi.com/mcp': 'serpapi',
  'https://mcp.firecrawl.dev/v2/mcp': 'firecrawl',
  '@brightdata/mcp': 'brightdata'
}

const FILES = Object.fromEntries(Object.entries(import.meta.glob<string>('./assets/mcp/*.{svg,png}', { eager: true, query: '?url', import: 'default' }))
  .map(([path, url]) => [path.replace(/^.*\/|\.\w+$/g, ''), url]))

type Running = { type: 'http'; url: string } | { type: 'stdio'; args: readonly string[] }

// Whether a server runs this: a remote's address, or a package at whichever version.
export function serverRuns(transport: Running, target: string): boolean {
  if (transport.type === 'http') return transport.url.replace(/\/+$/, '') === target.replace(/\/+$/, '')
  return transport.args.some((arg) => arg === target || (arg.startsWith(target) && /^[@:=]/.test(arg.slice(target.length))))
}

export function mcpMark(transport: Running): string | null {
  const target = Object.keys(MARKS).find((each) => serverRuns(transport, each))
  return FILES[MARKS[target ?? ''] ?? ''] ?? null
}

// What stands in for a server with no mark here: its name's first letter.
export const mcpInitial = (name: string) => (/[\p{L}\p{N}]/u.exec(name)?.[0] ?? '').toLocaleUpperCase()
