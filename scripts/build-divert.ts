import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { updateBundledNativeManifest } from './native-manifest.ts'

if (process.platform !== 'win32') {
  console.log('[build-divert]: Skipping WinDivert build on non-Windows platform')
  process.exit(0)
}

const cwd = process.cwd()
const divertDir = path.join(cwd, 'native', 'divert')
const outFilesDir = path.join(cwd, 'extra', 'files')
const assetsDir = path.join(divertDir, 'assets')

let targetArch: string = process.arch
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--')) {
    targetArch = arg.slice(2)
  }
}

const goArch = targetArch === 'arm64' ? 'arm64' : targetArch === 'ia32' ? '386' : 'amd64'
fs.mkdirSync(outFilesDir, { recursive: true })

const outExe = path.join(outFilesDir, 'prismclash-divert.exe')
console.log(`[build-divert]: Building prismclash-divert.exe (GOOS=windows GOARCH=${goArch})...`)
execFileSync('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', outExe, '.'], {
  cwd: divertDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    GOOS: 'windows',
    GOARCH: goArch
  }
})

if (goArch !== 'amd64') {
  throw new Error(
    `[build-divert]: Unsupported target arch "${goArch}" for bundled WinDivert64.sys (only amd64 assets are present)`
  )
}

for (const assetName of ['WinDivert.dll', 'WinDivert64.sys']) {
  const src = path.join(assetsDir, assetName)
  const dst = path.join(outFilesDir, assetName)
  if (!fs.existsSync(src)) {
    throw new Error(`Missing WinDivert asset: ${src}`)
  }
  fs.copyFileSync(src, dst)
}

updateBundledNativeManifest(outFilesDir, 'divert', outExe)
console.log('[build-divert]: Done')
