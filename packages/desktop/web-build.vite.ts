import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'
import packageJson from './package.json' with { type: 'json' }
import { WEB_BUILD_META } from './src/renderer/src/web/build-meta'

export const WEB_PAGE = 'web.html'

// Which build of the interface a set of output files is: asset names carry a hash of what is in them,
// so the names and the version say it, and the same sources build to the same id.
export function webBuildId(version: string, files: readonly string[]): string {
  const assets = files.filter((file) => file.startsWith('assets/')).sort()
  return createHash('sha256').update([version, ...assets].join('\n')).digest('hex').slice(0, 16)
}

// Build-only: the page a browser gets carries the id of its own build, and web-build.json says it to
// core, which the page asks when it reconnects (docs/WEB.md, 版本). In a meta tag rather than in the
// code, whose hash the id is made of.
export function webBuild(): Plugin {
  let build: string | null = null
  return {
    name: 'antumi-web-build',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler: (_html, context) => {
        if (context.path !== `/${WEB_PAGE}` || !context.bundle) return []
        build = webBuildId(packageJson.version, Object.keys(context.bundle))
        return [{ tag: 'meta', attrs: { name: WEB_BUILD_META, content: build }, injectTo: 'head' }]
      }
    },
    generateBundle() {
      if (!build) return this.error(`${WEB_PAGE} was not built`)
      this.emitFile({ type: 'asset', fileName: 'web-build.json', source: JSON.stringify({ version: packageJson.version, build }) })
    }
  }
}
