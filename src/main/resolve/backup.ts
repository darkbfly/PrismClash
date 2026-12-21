import { getAppConfig } from '../config'
import dayjs from 'dayjs'
import AdmZip from 'adm-zip'
import { dialog } from 'electron'
import { existsSync } from 'fs'
import { writeFile } from 'fs/promises'
import path from 'path'
import { mainWindow } from '..'
import {
  appConfigPath,
  controledMihomoConfigPath,
  dataDir,
  overrideConfigPath,
  overrideDir,
  profileConfigPath,
  profilesDir,
  subStoreDir,
  themesDir
} from '../utils/dirs'

const BACKUP_CONFIG_FILES = ['config.yaml', 'mihomo.yaml', 'profile.yaml', 'override.yaml']

function createBackupZip(): AdmZip {
  const zip = new AdmZip()
  const files = [
    appConfigPath(),
    controledMihomoConfigPath(),
    profileConfigPath(),
    overrideConfigPath()
  ]
  for (const file of files) {
    if (existsSync(file)) {
      zip.addLocalFile(file)
    }
  }

  const folders: Array<[string, string]> = [
    [themesDir(), 'themes'],
    [profilesDir(), 'profiles'],
    [overrideDir(), 'override'],
    [subStoreDir(), 'substore']
  ]
  for (const [folder, zipPath] of folders) {
    if (existsSync(folder)) {
      zip.addLocalFolder(folder, zipPath)
    }
  }

  return zip
}

function validateAndExtractZip(zip: AdmZip, targetDir: string): void {
  const entries = zip.getEntries()
  const hasKnownConfig = entries.some((entry) => {
    const normalized = entry.entryName.replace(/\\/g, '/').replace(/^\.\//, '')
    return BACKUP_CONFIG_FILES.includes(normalized)
  })
  if (!hasKnownConfig) {
    throw new Error('所选文件不是有效的 PrismClash / Sparkle 备份压缩包')
  }

  const resolvedRoot = path.resolve(targetDir)
  for (const entry of entries) {
    const resolvedEntry = path.resolve(resolvedRoot, entry.entryName)
    if (
      resolvedEntry !== resolvedRoot &&
      !resolvedEntry.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      throw new Error(`备份压缩包包含非法路径：${entry.entryName}`)
    }
  }

  zip.extractAllTo(resolvedRoot, true)
}

export async function exportLocalBackup(): Promise<string | null> {
  const defaultFileName = `prismclash_${process.platform}_${dayjs(new Date()).format('YYYY-MM-DD_HH-mm-ss')}.zip`
  const options: Electron.SaveDialogOptions = {
    title: '导出本地备份',
    defaultPath: defaultFileName,
    filters: [{ name: 'ZIP 备份文件', extensions: ['zip'] }]
  }
  const result = mainWindow
    ? await dialog.showSaveDialog(mainWindow, options)
    : await dialog.showSaveDialog(options)

  if (result.canceled || !result.filePath) {
    return null
  }

  const zip = createBackupZip()
  await writeFile(result.filePath, zip.toBuffer())
  return result.filePath
}

export async function importLocalBackup(): Promise<boolean> {
  const options: Electron.OpenDialogOptions = {
    title: '导入本地备份',
    properties: ['openFile'],
    filters: [{ name: 'ZIP 备份文件', extensions: ['zip'] }]
  }
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options)

  if (result.canceled || result.filePaths.length === 0) {
    return false
  }

  const zip = new AdmZip(result.filePaths[0])
  validateAndExtractZip(zip, dataDir())
  return true
}

export async function webdavBackup(): Promise<boolean> {
  const { createClient } = await import('webdav/dist/node/index.js')
  const {
    webdavUrl = '',
    webdavUsername = '',
    webdavPassword = '',
    webdavDir = 'prismclash'
  } = await getAppConfig()
  const zip = createBackupZip()
  const date = new Date()
  const zipFileName = `${process.platform}_${dayjs(date).format('YYYY-MM-DD_HH-mm-ss')}.zip`

  const client = createClient(webdavUrl, {
    username: webdavUsername,
    password: webdavPassword
  })
  try {
    await client.createDirectory(webdavDir)
  } catch {
    // ignore
  }

  return await client.putFileContents(`${webdavDir}/${zipFileName}`, zip.toBuffer())
}

export async function webdavRestore(filename: string): Promise<void> {
  const { createClient } = await import('webdav/dist/node/index.js')
  const {
    webdavUrl = '',
    webdavUsername = '',
    webdavPassword = '',
    webdavDir = 'prismclash'
  } = await getAppConfig()

  const client = createClient(webdavUrl, {
    username: webdavUsername,
    password: webdavPassword
  })
  const zipData = await client.getFileContents(`${webdavDir}/${filename}`)
  const zip = new AdmZip(zipData as Buffer)
  validateAndExtractZip(zip, dataDir())
}

export async function listWebdavBackups(): Promise<string[]> {
  const { createClient, parseXML, prepareFileFromProps } = await import('webdav/dist/node/index.js')
  const {
    webdavUrl = '',
    webdavUsername = '',
    webdavPassword = '',
    webdavDir = 'prismclash'
  } = await getAppConfig()

  const client = createClient(webdavUrl, {
    username: webdavUsername,
    password: webdavPassword
  })
  // webdav 的 getDirectoryContents 调用 3 参数 joinURL(..., "/")，url-join 5.1.0+
  // 会丢弃末尾独立的 "/"，导致 PROPFIND 集合 URL 缺失尾斜杠（截至 webdav@5.12.0 /
  // url-join@6.0.1 未修复）。上游修复后删除此兼容块，恢复
  // client.getDirectoryContents(webdavDir, { glob: '*.zip' })。
  const segments = webdavDir.split('/').filter(Boolean)
  const collectionUrl = new URL(webdavUrl)
  collectionUrl.pathname = `${collectionUrl.pathname.replace(/\/?$/, '/')}${segments
    .map((segment) => `${encodeURIComponent(segment)}/`)
    .join('')}`
  const selfPath = collectionUrl.pathname.replace(/\/$/, '')
  const response = await client.customRequest(`${segments.join('/')}/`, {
    url: collectionUrl.href,
    method: 'PROPFIND',
    headers: {
      Accept: 'text/plain,application/xml',
      Depth: '1'
    }
  } as Parameters<typeof client.customRequest>[1] & { url: string })
  const responseData = await response.text()
  if (!responseData) {
    throw new Error('Failed parsing directory contents: Empty response')
  }
  const davResp = await parseXML(responseData)
  const files: string[] = []
  for (const item of davResp.multistatus.response) {
    if (!item.href || !('propstat' in item) || !item.propstat?.prop) continue
    const hrefPath = new URL(item.href, collectionUrl).pathname.replace(/\/$/, '')
    if (hrefPath === selfPath) continue
    const file = prepareFileFromProps(item.propstat.prop, hrefPath)
    if (file.type !== 'file') continue
    const filename = decodeURIComponent(file.basename)
    if (filename.endsWith('.zip')) files.push(filename)
  }
  return files
}

export async function webdavDelete(filename: string): Promise<void> {
  const { createClient } = await import('webdav/dist/node/index.js')
  const {
    webdavUrl = '',
    webdavUsername = '',
    webdavPassword = '',
    webdavDir = 'prismclash'
  } = await getAppConfig()

  const client = createClient(webdavUrl, {
    username: webdavUsername,
    password: webdavPassword
  })
  await client.deleteFile(`${webdavDir}/${filename}`)
}
