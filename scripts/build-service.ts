import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { updateBundledNativeManifest } from './native-manifest.ts'

const cwd = process.cwd()
const serviceDir = path.join(cwd, 'native', 'service')
const outFilesDir = path.join(cwd, 'extra', 'files')

let targetArch: string = process.arch
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--')) {
    targetArch = arg.slice(2)
  }
}

const isWin = process.platform === 'win32'
const goOS = isWin ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
const goArch = targetArch === 'arm64' ? 'arm64' : targetArch === 'ia32' ? '386' : 'amd64'
const ext = isWin ? '.exe' : ''

fs.mkdirSync(outFilesDir, { recursive: true })

const outBin = path.join(outFilesDir, `prismclash-service${ext}`)
console.log(`[build-service]: Building prismclash-service${ext} (GOOS=${goOS} GOARCH=${goArch})...`)
execFileSync('go', ['build', '-trimpath', '-ldflags', '-s -w', '-o', outBin, '.'], {
  cwd: serviceDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    GOOS: goOS,
    GOARCH: goArch
  }
})

if (isWin) {
  updateBundledNativeManifest(outFilesDir, 'service', outBin)
}
console.log('[build-service]: Done')
