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
  const files = await client.getDirectoryContents(webdavDir, { glob: '*.zip' })
  return files.map((file) => file.basename)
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
