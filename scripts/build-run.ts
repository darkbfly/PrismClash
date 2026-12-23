import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { updateBundledNativeManifest } from './native-manifest.ts'

if (process.platform !== 'win32') {
  console.log('[build-run]: Skipping runner build on non-Windows platform')
  process.exit(0)
}

const cwd = process.cwd()
const runDir = path.join(cwd, 'native', 'run')
const outFilesDir = path.join(cwd, 'extra', 'files')

let targetArch: string = process.arch
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--')) {
    targetArch = arg.slice(2)
  }
}

const goArch = targetArch === 'arm64' ? 'arm64' : targetArch === 'ia32' ? '386' : 'amd64'
fs.mkdirSync(outFilesDir, { recursive: true })

const outExe = path.join(outFilesDir, 'prismclash-run.exe')
console.log(`[build-run]: Building prismclash-run.exe (GOOS=windows GOARCH=${goArch})...`)
execFileSync('go', ['build', '-trimpath', '-ldflags', '-s -w -H=windowsgui', '-o', outExe, '.'], {
  cwd: runDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    GOOS: 'windows',
    GOARCH: goArch
  }
})

updateBundledNativeManifest(outFilesDir, 'run', outExe)
console.log('[build-run]: Done')
