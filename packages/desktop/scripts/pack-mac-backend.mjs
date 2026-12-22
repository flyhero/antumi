// Packs out/backend, bundled for macOS, into the archives the app installs on a Mac it runs its
// backend on over SSH (docs/REMOTE.md): build/linux-backend/backend-darwin-<arch>.tar.gz for both
// architectures and, beside each, what the app checks it against. Runs after
// `bundle-backend.mjs --platform darwin --linux-backend`, on any system: node-pty's macOS bindings
// are its prebuilds, copied rather than compiled. Each archive carries only its own.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const backend = path.join(desktop, 'out', 'backend')
const out = path.join(desktop, 'build', 'linux-backend')
const prebuilds = path.join(backend, 'node_modules/node-pty/prebuilds')
const ARCHES = ['arm64', 'x64']

for (const arch of ARCHES) {
  if (!existsSync(path.join(prebuilds, `darwin-${arch}`, 'pty.node'))) {
    throw new Error(`[pack-mac-backend] out/backend holds no node-pty for darwin-${arch}: run bundle-backend.mjs --platform darwin --linux-backend first`)
  }
}
if (!existsSync(path.join(backend, 'backend-control.mjs'))) throw new Error('[pack-mac-backend] out/backend was bundled without --linux-backend')

const { version } = JSON.parse(readFileSync(path.join(desktop, 'package.json'), 'utf8'))
mkdirSync(out, { recursive: true })
for (const arch of ARCHES) {
  const name = `backend-darwin-${arch}`
  const archive = path.join(out, `${name}.tar.gz`)
  const stage = mkdtempSync(path.join(tmpdir(), 'antumi-mac-backend-'))
  try {
    const other = ARCHES.filter((each) => each !== arch).map((each) => path.join(prebuilds, `darwin-${each}`))
    cpSync(backend, stage, { recursive: true, filter: (file) => !other.some((skip) => file === skip || file.startsWith(`${skip}${path.sep}`)) })
    // node-pty runs it to start every terminal; a copy may have lost the exec bit.
    chmodSync(path.join(stage, 'node_modules/node-pty/prebuilds', `darwin-${arch}`, 'spawn-helper'), 0o755)
    rmSync(archive, { force: true })
    // Without it, tar on a Mac adds a ._ file for each file's extended attributes.
    execFileSync('tar', ['-czf', archive, '-C', stage, '.'], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  const bytes = readFileSync(archive)
  const manifest = { file: path.basename(archive), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, version }
  writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`[pack-mac-backend] ${manifest.file} ${(manifest.size / 1024 / 1024).toFixed(1)}MB ${manifest.sha256}`)
}
