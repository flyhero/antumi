// electron-builder skips afterSign when it has no Apple identity. Even local builds need a valid
// signature for notifications because packaging changes Electron's Info.plist.
import { execFileSync } from 'node:child_process'
import { closeSync, openSync, readdirSync, readSync } from 'node:fs'
import path from 'node:path'

// A Mach-O file's first four bytes, thin or universal, in either byte order.
const MACH_O = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'])

function isMachO(file) {
  const fd = openSync(file, 'r')
  try {
    const head = Buffer.alloc(4)
    return readSync(fd, head, 0, 4, 0) === 4 && MACH_O.has(head.toString('hex'))
  } finally {
    closeSync(fd)
  }
}

// Every piece of code in the app: loose Mach-O files (node-pty's binding and spawn-helper under
// Resources among them, which codesign --deep never reaches) and the bundles that hold the rest.
// Symlinks are skipped, or a framework's Versions/Current would be signed a second time.
function codeIn(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      codeIn(full, found)
      if (/\.(app|framework)$/.test(entry.name)) found.push(full)
    } else if (entry.isFile() && isMachO(full)) {
      found.push(full)
    }
  }
  return found
}

const depth = (file) => file.split(path.sep).length

// A full fingerprint avoids selecting another certificate with the same common name.
export function macSigning(env) {
  const { ANTUMI_MAC_SIGN_IDENTITY: fingerprint, ANTUMI_MAC_KEYCHAIN: keychain } = env
  if (!fingerprint && !keychain) return { sign: ['--sign', '-'], verify: [] }
  if (!fingerprint || !/^[a-f0-9]{40}$/i.test(fingerprint)) {
    throw new Error('ANTUMI_MAC_SIGN_IDENTITY must be a 40-digit certificate fingerprint')
  }
  if (env.CSC_IDENTITY_AUTO_DISCOVERY !== 'false' || env.CSC_LINK || env.CSC_NAME) {
    throw new Error('Disable Apple signing with CSC_IDENTITY_AUTO_DISCOVERY=false when using a fixed self-signed identity')
  }
  return {
    sign: ['--sign', fingerprint, '--timestamp=none', ...(keychain ? ['--keychain', keychain] : [])],
    verify: [`-R=certificate leaf = H"${fingerprint}"`]
  }
}

export default async function signMac({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName !== 'darwin') return
  const { sign, verify } = macSigning(process.env)
  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`)
  const codesign = (args) => execFileSync('/usr/bin/codesign', args, { stdio: ['ignore', 'ignore', 'inherit'] })
  // Inside out: codesign seals what a bundle holds, so whatever it holds is signed first.
  const pieces = codeIn(app).sort((a, b) => depth(b) - depth(a))
  for (const piece of [...pieces, app]) codesign(['--force', ...sign, piece])
  codesign(['--verify', '--deep', '--strict', ...verify, app])
  console.log(`  • ${verify.length ? 'self' : 'ad-hoc'} signed  ${pieces.length + 1} pieces of ${path.basename(app)}`)
}
