import { execFile, execSync, spawn } from 'child_process'
import { app, dialog, nativeImage, nativeTheme, shell } from 'electron'
import { readFile, readdir } from 'fs/promises'
import path from 'path'
import { promisify } from 'util'
import { setupFirewallRules } from '@uruhalushia/sparkle-native'
import {
  dataDir,
  exePath,
  mihomoCorePath,
  overridePath,
  profilePath,
  resourcesDir,
  resourcesFilesDir,
  taskDir
} from '../utils/dirs'
import { copyFileSync, writeFileSync } from 'fs'
import { execWithElevation } from '../utils/elevation'

export function getFilePath(
  ext: string[],
  title = '选择订阅文件',
  filterName = `${ext} file`
): string[] | undefined {
  return dialog.showOpenDialogSync({
    title,
    filters: [{ name: filterName, extensions: ext }],
    properties: ['openFile']
  })
}

export async function scanExeInFolder(
  dirPath?: string
): Promise<{ folder: string; files: string[] } | undefined> {
  let targetDir = dirPath?.trim()
  if (!targetDir) {
    const selected = dialog.showOpenDialogSync({
      title: '选择要扫描的程序目录',
      properties: ['openDirectory']
    })
    if (!selected || !selected[0]) return undefined
    targetDir = selected[0]
  }

  const maxDepth = 10
  const maxFiles = 500
  const results = new Set<string>()

  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || results.size >= maxFiles) return
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.size >= maxFiles) break
      const fullPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.exe')) {
        results.add(fullPath)
      }
    }
  }

  await walk(targetDir, 0)
  return {
    folder: targetDir,
    files: Array.from(results).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function globPathToRegExp(pattern: string): RegExp {
  let pat = pattern.replaceAll('\\', '/').toLowerCase()
  if (pat.endsWith('/')) {
    pat += '**'
  }
  let source = '^'
  for (let i = 0; i < pat.length; i++) {
    if (pat[i] === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i++
        }
      } else {
        source += '[^/]*'
      }
    } else if (pat[i] === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(pat[i])
    }
  }
  source += '$'
  return new RegExp(source)
}

function resolveWildcardBaseDir(normalizedPattern: string): string {
  const parts = normalizedPattern.replaceAll('\\', '/').split('/')
  const staticParts: string[] = []
  for (const part of parts) {
    if (part.includes('*') || part.includes('?')) break
    staticParts.push(part)
  }
  if (staticParts.length === 0) return ''
  let base = staticParts.join('/')
  if (/^[a-zA-Z]:$/.test(base)) {
    base += '/'
  }
  return path.normalize(base)
}

function patternSegmentToRegExp(segment: string): RegExp {
  const seg = segment.toLowerCase()
  let source = '^'
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] === '*') {
      if (seg[i + 1] === '*') {
        source += '.*'
        i++
      } else {
        source += '.*'
      }
    } else if (seg[i] === '?') {
      source += '.'
    } else {
      source += escapeRegExp(seg[i])
    }
  }
  source += '$'
  return new RegExp(source)
}

export async function previewWildcardExe(rawPattern: string): Promise<{
  normalizedPattern: string
  baseDir: string
  matches: string[]
  truncated: boolean
  error?: string
}> {
  const trimmed = rawPattern.trim().replace(/^["']|["']$/g, '')
  if (!trimmed) {
    return { normalizedPattern: '', baseDir: '', matches: [], truncated: false }
  }

  const isDirPrefix = trimmed.endsWith('\\') || trimmed.endsWith('/')
  const normalizedPattern = isDirPrefix ? `${trimmed}**` : trimmed
  const baseDir = resolveWildcardBaseDir(normalizedPattern)

  if (!baseDir) {
    return {
      normalizedPattern,
      baseDir: '',
      matches: [],
      truncated: false,
      error: '请填写包含盘符或目录前缀的路径通配符'
    }
  }

  const matcher = globPathToRegExp(normalizedPattern)
  const relPattern = normalizedPattern
    .replaceAll('\\', '/')
    .slice(baseDir.replaceAll('\\', '/').replace(/\/$/, '').length)
    .replace(/^\/+/, '')
  const patternSegments = relPattern ? relPattern.split('/').filter(Boolean) : []
  const segmentMatchers = patternSegments.map((seg) => ({
    raw: seg,
    hasGlobStar: seg.includes('**'),
    re: patternSegmentToRegExp(seg)
  }))

  const matches: string[] = []
  const maxMatches = 200
  const maxDepth = 10
  const maxVisitedDirs = 3000
  let visitedDirs = 0
  let truncated = false

  const walk = async (currentDir: string, depth: number, unbounded: boolean): Promise<void> => {
    if (depth > maxDepth || matches.length >= maxMatches || visitedDirs >= maxVisitedDirs) {
      if (matches.length >= maxMatches || visitedDirs >= maxVisitedDirs) {
        truncated = true
      }
      return
    }
    visitedDirs++
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    const segRule = !unbounded && depth < segmentMatchers.length ? segmentMatchers[depth] : null
    for (const entry of entries) {
      if (matches.length >= maxMatches) {
        truncated = true
        break
      }
      const fullPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        if (segRule) {
          if (segRule.raw === '**') {
            await walk(fullPath, depth + 1, true)
          } else if (segRule.re.test(entry.name.toLowerCase())) {
            await walk(fullPath, depth + 1, segRule.hasGlobStar)
          }
        } else {
          await walk(fullPath, depth + 1, unbounded)
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.exe')) {
        if (matcher.test(fullPath.replaceAll('\\', '/').toLowerCase())) {
          matches.push(fullPath)
        }
      }
    }
  }

  try {
    await walk(baseDir, 0, false)
  } catch {
    return {
      normalizedPattern,
      baseDir,
      matches: [],
      truncated: false,
      error: `无法访问目录：${baseDir}`
    }
  }

  matches.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
  return {
    normalizedPattern: trimmed,
    baseDir,
    matches,
    truncated
  }
}

export async function readTextFile(filePath: string): Promise<string> {
  return await readFile(filePath, 'utf8')
}

export async function readImageFileDataURL(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.ico' || ext === '.icns') {
    const image = nativeImage.createFromPath(filePath)
    if (image.isEmpty()) throw new Error('Failed to load image')
    return image.toDataURL()
  }
  const mimeType =
    ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png'
  const data = await readFile(filePath)

  return `data:${mimeType};base64,${data.toString('base64')}`
}

export function openFile(type: 'profile' | 'override', id: string, ext?: 'yaml' | 'js'): void {
  if (type === 'profile') {
    shell.openPath(profilePath(id))
  }
  if (type === 'override') {
    shell.openPath(overridePath(id, ext || 'js'))
  }
}

export async function openUWPTool(): Promise<void> {
  const execFilePromise = promisify(execFile)
  const uwpToolPath = path.join(resourcesDir(), 'files', 'enableLoopback.exe')
  await execFilePromise(uwpToolPath)
}

export async function setupFirewall(): Promise<void> {
  if (process.platform === 'win32') {
    setupFirewallRules([
      { name: 'mihomo', applicationPath: mihomoCorePath('mihomo') },
      { name: 'mihomo-alpha', applicationPath: mihomoCorePath('mihomo-alpha') },
      { name: 'PrismClash', applicationPath: exePath() }
    ])
  }
}

export function setNativeTheme(theme: 'system' | 'light' | 'dark'): void {
  nativeTheme.themeSource = theme
}

const elevateTaskXml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers />
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>false</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>3</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>"${path.join(taskDir(), `prismclash-run.exe`)}"</Command>
      <Arguments>"${exePath()}"</Arguments>
    </Exec>
  </Actions>
</Task>
`

function prepareElevateTaskFile(): string {
  const taskFilePath = path.join(taskDir(), `prismclash-run.xml`)
  writeFileSync(taskFilePath, Buffer.from(`\ufeff${elevateTaskXml}`, 'utf-16le'))
  copyFileSync(
    path.join(resourcesFilesDir(), 'prismclash-run.exe'),
    path.join(taskDir(), 'prismclash-run.exe')
  )
  return taskFilePath
}

export function createElevateTaskSync(): void {
  const taskFilePath = prepareElevateTaskFile()
  execSync(
    `%SystemRoot%\\System32\\schtasks.exe /create /tn "prismclash-run" /xml "${taskFilePath}" /f`
  )
}

export async function createElevateTask(): Promise<void> {
  const taskFilePath = prepareElevateTaskFile()
  await execWithElevation('schtasks.exe', [
    '/create',
    '/tn',
    'prismclash-run',
    '/xml',
    taskFilePath,
    '/f'
  ])
}

export async function deleteElevateTask(): Promise<void> {
  try {
    execSync(`%SystemRoot%\\System32\\schtasks.exe /delete /tn "prismclash-run" /f`)
  } catch {
    // ignore
  }
}

export async function checkElevateTask(): Promise<boolean> {
  try {
    execSync(`%SystemRoot%\\System32\\schtasks.exe /query /tn "prismclash-run"`, { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

export function resetAppConfig(): void {
  if (process.platform === 'win32') {
    spawn(
      'cmd',
      [
        '/C',
        `"timeout /t 2 /nobreak >nul && rmdir /s /q "${dataDir()}" && start "" "${exePath()}""`
      ],
      {
        shell: true,
        detached: true
      }
    ).unref()
  } else {
    const script = `while kill -0 ${process.pid} 2>/dev/null; do
  sleep 0.1
done
  rm -rf '${dataDir()}'
  ${process.argv.join(' ')} & disown
exit
`
    spawn('sh', ['-c', `"${script}"`], {
      shell: true,
      detached: true,
      stdio: 'ignore'
    })
  }
  app.quit()
}
