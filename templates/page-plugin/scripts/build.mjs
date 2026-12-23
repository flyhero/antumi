import { readFile, readdir, mkdir, writeFile, cp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { build } from 'esbuild'
import { zipSync } from 'fflate'
import { PluginManifest } from '@antumi/plugin-sdk'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = PluginManifest.parse(JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')))
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
if (pkg.version !== manifest.version) throw new Error('package.json and manifest.json versions must match')
if (manifest.entry?.main !== 'main.mjs') throw new Error('Expected main.mjs entry')
const dist = path.join(root, 'dist')
const artifact = path.join(dist, 'plugin')
await rm(artifact, { recursive: true, force: true })
await mkdir(path.join(artifact, 'page'), { recursive: true })
await build({ entryPoints: [path.join(root, 'src/main.ts')], outfile: path.join(artifact, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22' })
// The page runs only plain scripts from its own folder: an IIFE, no ES modules and no inline code.
// Neither bundle is minified: the market does not list code it cannot read.
await build({ entryPoints: [path.join(root, 'src/page/main.ts')], outfile: path.join(artifact, 'page/page.js'), bundle: true, platform: 'browser', format: 'iife', target: 'es2022' })
for (const name of ['index.html', 'page.css']) await cp(path.join(root, 'src/page', name), path.join(artifact, 'page', name))
await writeFile(path.join(artifact, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
// A logo file the manifest names goes into the package beside it, at the same path.
const iconFile = manifest.icon && 'file' in manifest.icon ? manifest.icon.file : null
if (iconFile) {
  await mkdir(path.dirname(path.join(artifact, iconFile)), { recursive: true })
  await cp(path.join(root, iconFile), path.join(artifact, iconFile))
}

const files = {}
for (const entry of await readdir(artifact, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue
  const file = path.join(entry.parentPath, entry.name)
  files[path.relative(artifact, file).split(path.sep).join('/')] = new Uint8Array(await readFile(file))
}
const name = `${pkg.name}-${pkg.version}.zip`
await writeFile(path.join(dist, name), zipSync(files))
process.stdout.write(`Built dist/${name}\n`)
