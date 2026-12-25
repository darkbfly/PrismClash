import axios, { type AxiosRequestConfig } from 'axios'
import AdmZip from 'adm-zip'
import { createHash } from 'crypto'
import { existsSync } from 'fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { getAppConfig, getControledMihomoConfig } from '../config'
import {
  initService,
  installService,
  serviceStatus,
  stopService,
  uninstallService
} from '../service/manager'
import {
  assertValidNativeComponent,
  getNativeBinaryInfo,
  nativeComponentDir,
  nativeUpdatedPath,
  nativeUserDir,
  resourcesFilesDir,
  taskDir
} from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import { restartDivertAfterUpgrade, stopDivertForUpgrade } from './divert'

const NATIVE_COMPONENTS: readonly NativeComponentId[] = ['divert', 'service', 'run']
const NATIVE_RELEASE_BASE_URL =
  'https://github.com/darkbfly/PrismClash/releases/download/native-latest'
const NATIVE_MANIFEST_URL = `${NATIVE_RELEASE_BASE_URL}/native-manifest.json`

const COMPONENT_LABELS: Record<NativeComponentId, string> = {
  divert: 'WinDivert 分流引擎',
  service: 'PrismClash 系统服务',
  run: '开机提权启动器'
}

interface NativeManifestComponent {
  version: string
  commit?: string
  commitTime?: string
  buildTime?: string
  exeSha256: string
  zipSha256?: string
  size?: number
  assetName?: string
  publishedAt?: string
}

interface NativeManifest {
  updatedAt?: string
  components: Partial<Record<NativeComponentId, NativeManifestComponent>>
}

let nativeOpQueue: Promise<void> = Promise.resolve()

function serializeNativeOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = nativeOpQueue.catch(() => {}).then(fn)
  nativeOpQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function localManifestPath(): string {
  return path.join(nativeUserDir(), 'native-manifest.json')
}

async function atomicCopyFile(src: string, dst: string): Promise<void> {
  const tmpDst = `${dst}.${process.pid}.${Date.now()}.tmp`
  await copyFile(src, tmpDst)
  try {
    await rename(tmpDst, dst)
  } catch (error) {
    await rm(tmpDst, { force: true }).catch(() => {})
    throw error
  }
}

async function buildAxiosConfig(
  responseType: AxiosRequestConfig['responseType']
): Promise<AxiosRequestConfig> {
  const [{ 'mixed-port': mixedPort = 7890 }, { githubToken }] = await Promise.all([
    getControledMihomoConfig(),
    getAppConfig()
  ])
  const token = githubToken?.trim()
  return {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    ...(mixedPort !== 0 && {
      proxy: {
        protocol: 'http',
        host: '127.0.0.1',
        port: mixedPort
      }
    }),
    timeout: 60000,
    responseType
  }
}

async function computeSha256FromBuffer(buf: Buffer): Promise<string> {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

async function computeFileSha256(filePath: string): Promise<string | undefined> {
  if (!existsSync(filePath)) return undefined
  const buf = await readFile(filePath)
  return await computeSha256FromBuffer(buf)
}

async function readManifestFile(file: string): Promise<NativeManifest> {
  if (!existsSync(file)) {
    return { components: {} }
  }
  try {
    const raw = await readFile(file, 'utf-8')
    const parsed = JSON.parse(raw) as NativeManifest
    return {
      updatedAt: parsed.updatedAt,
      components: parsed.components ?? {}
    }
  } catch {
    return { components: {} }
  }
}

async function readLocalManifest(): Promise<NativeManifest> {
  return await readManifestFile(localManifestPath())
}

async function readBundledManifest(): Promise<NativeManifest> {
  return await readManifestFile(path.join(resourcesFilesDir(), 'bundled-native-manifest.json'))
}

async function writeLocalManifest(manifest: NativeManifest): Promise<void> {
  await mkdir(nativeUserDir(), { recursive: true })
  const target = localManifestPath()
  const tmpTarget = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmpTarget, JSON.stringify(manifest, null, 2), 'utf-8')
  try {
    await rename(tmpTarget, target)
  } catch (error) {
    await rm(tmpTarget, { force: true }).catch(() => {})
    throw error
  }
}

async function fetchRemoteManifest(): Promise<NativeManifest> {
  const config = await buildAxiosConfig('json')
  const res = await axios.get<NativeManifest>(NATIVE_MANIFEST_URL, config)
  if (!res.data || typeof res.data !== 'object' || !res.data.components) {
    throw new Error('远程 native-manifest.json 格式无效')
  }
  return res.data
}

function exeFileName(component: NativeComponentId): string {
  const isWin = process.platform === 'win32'
  return `prismclash-${component}${isWin ? '.exe' : ''}`
}

function isRemoteNewer(
  currentSha256: string | undefined,
  currentMeta: NativeManifestComponent | undefined,
  remoteMeta: NativeManifestComponent | undefined
): boolean {
  if (!remoteMeta?.exeSha256) return false
  if (currentSha256 && currentSha256.toLowerCase() === remoteMeta.exeSha256.toLowerCase()) {
    return false
  }
  if (currentMeta?.commit && remoteMeta.commit && currentMeta.commit === remoteMeta.commit) {
    return false
  }
  const currentCommitMs = currentMeta?.commitTime ? Date.parse(currentMeta.commitTime) : NaN
  const remoteCommitMs = remoteMeta.commitTime ? Date.parse(remoteMeta.commitTime) : NaN
  if (Number.isFinite(currentCommitMs) && Number.isFinite(remoteCommitMs)) {
    return remoteCommitMs > currentCommitMs
  }
  const currentTimeRaw = currentMeta?.publishedAt || currentMeta?.buildTime
  const currentMs = currentTimeRaw ? Date.parse(currentTimeRaw) : NaN
  const remoteMs = remoteMeta.publishedAt ? Date.parse(remoteMeta.publishedAt) : NaN
  if (Number.isFinite(currentMs) && Number.isFinite(remoteMs)) {
    return remoteMs > currentMs
  }
  return Boolean(currentSha256)
}

async function buildComponentState(
  component: NativeComponentId,
  localManifest: NativeManifest,
  remoteManifest?: NativeManifest,
  bundledManifest?: NativeManifest
): Promise<NativeComponentUpdateInfo> {
  const info = getNativeBinaryInfo(component)
  const currentSha256 = await computeFileSha256(info.path)
  const currentMeta =
    info.source === 'updated'
      ? localManifest.components[component]
      : bundledManifest?.components[component]
  const remoteMeta = remoteManifest?.components[component]

  const currentVersion =
    info.source === 'updated'
      ? (currentMeta?.version ?? '已热更新')
      : currentMeta?.version && currentMeta.version !== 'bundled'
        ? currentMeta.version
        : '内置版本'

  const hasUpdate =
    process.platform === 'win32' && isRemoteNewer(currentSha256, currentMeta, remoteMeta)

  return {
    component,
    label: COMPONENT_LABELS[component],
    supported: process.platform === 'win32',
    currentSource: info.source,
    currentPath: info.path,
    currentVersion,
    currentSha256,
    latestVersion: remoteMeta?.version,
    latestSha256: remoteMeta?.exeSha256,
    latestSize: remoteMeta?.size,
    publishedAt: remoteMeta?.publishedAt,
    hasUpdate
  }
}

export async function getLocalNativeStates(): Promise<NativeUpdateSummary> {
  const [localManifest, bundledManifest] = await Promise.all([
    readLocalManifest(),
    readBundledManifest()
  ])
  const items = await Promise.all(
    NATIVE_COMPONENTS.map((comp) =>
      buildComponentState(comp, localManifest, undefined, bundledManifest)
    )
  )
  return {
    checkedAt: undefined,
    items
  }
}

export async function checkNativeUpdates(): Promise<NativeUpdateSummary> {
  const [localManifest, remoteManifest, bundledManifest] = await Promise.all([
    readLocalManifest(),
    fetchRemoteManifest(),
    readBundledManifest()
  ])
  const items = await Promise.all(
    NATIVE_COMPONENTS.map((comp) =>
      buildComponentState(comp, localManifest, remoteManifest, bundledManifest)
    )
  )
  return {
    checkedAt: new Date().toISOString(),
    items
  }
}

async function ensureDivertDriverAssets(targetDir: string, extractDir: string): Promise<void> {
  for (const assetName of ['WinDivert.dll', 'WinDivert64.sys']) {
    const extracted = path.join(extractDir, assetName)
    const target = path.join(targetDir, assetName)
    if (existsSync(extracted)) {
      await atomicCopyFile(extracted, target)
      continue
    }
    if (!existsSync(target)) {
      const bundled = path.join(resourcesFilesDir(), assetName)
      if (existsSync(bundled)) {
        await atomicCopyFile(bundled, target)
      }
    }
  }
}

async function replaceServiceBinaryWithRollback(
  newExePath: string | null,
  targetDir: string,
  targetExe: string
): Promise<void> {
  const backupDir = await mkdtemp(path.join(tmpdir(), 'prismclash-service-bak-'))
  const backupExe = path.join(backupDir, 'prismclash-service.exe')
  const hadPreviousUpdated = existsSync(targetExe)

  if (hadPreviousUpdated) {
    await copyFile(targetExe, backupExe)
  }

  const status = await serviceStatus().catch(() => 'unknown' as const)
  const wasInstalled = status === 'running' || status === 'stopped'

  try {
    if (status === 'running') {
      await stopService()
    }
    if (wasInstalled) {
      await uninstallService()
    }

    if (newExePath) {
      await mkdir(targetDir, { recursive: true })
      await atomicCopyFile(newExePath, targetExe)
    } else {
      await rm(targetDir, { recursive: true, force: true })
    }

    if (wasInstalled) {
      await installService()
      await initService()
    }
  } catch (error) {
    // Roll back binary file and restore previous service registration if possible
    try {
      if (hadPreviousUpdated && existsSync(backupExe)) {
        await mkdir(targetDir, { recursive: true })
        await atomicCopyFile(backupExe, targetExe)
      } else {
        await rm(targetExe, { force: true }).catch(() => {})
      }
      if (wasInstalled) {
        await installService().catch(() => {})
        await initService().catch(() => {})
      }
    } catch {
      // ignore secondary rollback failure and surface original error
    }
    throw error
  } finally {
    await rm(backupDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function upgradeSingleWithManifest(
  component: NativeComponentId,
  remoteManifest: NativeManifest
): Promise<NativeComponentUpdateInfo> {
  assertValidNativeComponent(component)
  if (process.platform !== 'win32') {
    throw new Error('当前仅支持在 Windows 平台单独升级 Native 组件')
  }

  const remoteMeta = remoteManifest.components[component]
  if (!remoteMeta || !remoteMeta.assetName || !remoteMeta.exeSha256) {
    throw new Error(`远程清单中缺少 ${component} 的发布信息`)
  }

  const currentInfo = getNativeBinaryInfo(component)
  const currentSha256 = await computeFileSha256(currentInfo.path)
  if (currentSha256 && currentSha256.toLowerCase() === remoteMeta.exeSha256.toLowerCase()) {
    const localManifest = await readLocalManifest()
    const bundledManifest = await readBundledManifest()
    return await buildComponentState(component, localManifest, remoteManifest, bundledManifest)
  }

  const downloadUrl = `${NATIVE_RELEASE_BASE_URL}/${remoteMeta.assetName}`
  const axiosConfig = await buildAxiosConfig('arraybuffer')
  const res = await axios.get<ArrayBuffer>(downloadUrl, axiosConfig)
  const zipBuffer = Buffer.from(res.data)

  if (remoteMeta.zipSha256) {
    const actualZipSha256 = await computeSha256FromBuffer(zipBuffer)
    if (actualZipSha256 !== remoteMeta.zipSha256.toLowerCase()) {
      throw new Error(`${component} 安装包 SHA256 校验失败`)
    }
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), `prismclash-native-${component}-`))
  try {
    const zip = new AdmZip(zipBuffer)
    zip.extractAllTo(tempDir, true)

    const exeName = exeFileName(component)
    const extractedExe = path.join(tempDir, exeName)
    if (!existsSync(extractedExe)) {
      throw new Error(`更新包中未找到 ${exeName}`)
    }

    const actualExeSha256 = await computeFileSha256(extractedExe)
    if (!actualExeSha256 || actualExeSha256 !== remoteMeta.exeSha256.toLowerCase()) {
      throw new Error(`${exeName} SHA256 校验失败`)
    }

    const targetDir = nativeComponentDir(component)
    const targetExe = nativeUpdatedPath(component)

    if (component === 'divert') {
      await mkdir(targetDir, { recursive: true })
      const wasRunning = await stopDivertForUpgrade()
      try {
        await atomicCopyFile(extractedExe, targetExe)
        await ensureDivertDriverAssets(targetDir, tempDir)
      } finally {
        await restartDivertAfterUpgrade(wasRunning).catch(async (error) => {
          await appendAppLog(`[NativeUpdater]: restart divert failed after upgrade, ${error}\n`)
        })
      }
    } else if (component === 'service') {
      await replaceServiceBinaryWithRollback(extractedExe, targetDir, targetExe)
    } else {
      await mkdir(targetDir, { recursive: true })
      await atomicCopyFile(extractedExe, targetExe)
      const taskExe = path.join(taskDir(), exeName)
      if (existsSync(taskExe)) {
        await atomicCopyFile(targetExe, taskExe)
      }
    }

    const localManifest = await readLocalManifest()
    localManifest.updatedAt = new Date().toISOString()
    localManifest.components[component] = {
      ...remoteMeta,
      publishedAt: remoteMeta.publishedAt || localManifest.updatedAt
    }
    await writeLocalManifest(localManifest)

    await appendAppLog(
      `[NativeUpdater]: upgraded ${component} to ${remoteMeta.version} (${actualExeSha256})\n`
    )

    const bundledManifest = await readBundledManifest()
    return await buildComponentState(component, localManifest, remoteManifest, bundledManifest)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function upgradeNativeComponent(
  component: NativeComponentId
): Promise<NativeComponentUpdateInfo> {
  assertValidNativeComponent(component)
  return await serializeNativeOp(async () => {
    const remoteManifest = await fetchRemoteManifest()
    return await upgradeSingleWithManifest(component, remoteManifest)
  })
}

export async function upgradeAllNativeComponents(): Promise<NativeUpdateSummary> {
  return await serializeNativeOp(async () => {
    const [remoteManifest, localManifest, bundledManifest] = await Promise.all([
      fetchRemoteManifest(),
      readLocalManifest(),
      readBundledManifest()
    ])
    const states = await Promise.all(
      NATIVE_COMPONENTS.map((comp) =>
        buildComponentState(comp, localManifest, remoteManifest, bundledManifest)
      )
    )

    for (const state of states) {
      if (state.hasUpdate) {
        await upgradeSingleWithManifest(state.component, remoteManifest)
      }
    }

    const nextLocalManifest = await readLocalManifest()
    const nextItems = await Promise.all(
      NATIVE_COMPONENTS.map((comp) =>
        buildComponentState(comp, nextLocalManifest, remoteManifest, bundledManifest)
      )
    )
    return {
      checkedAt: new Date().toISOString(),
      items: nextItems
    }
  })
}

export async function resetNativeComponent(
  component: NativeComponentId
): Promise<NativeComponentUpdateInfo> {
  assertValidNativeComponent(component)
  return await serializeNativeOp(async () => {
    const targetDir = nativeComponentDir(component)
    const targetExe = nativeUpdatedPath(component)

    if (component === 'divert') {
      const wasRunning = await stopDivertForUpgrade()
      try {
        await rm(targetDir, { recursive: true, force: true })
      } finally {
        await restartDivertAfterUpgrade(wasRunning).catch(() => {})
      }
    } else if (component === 'service') {
      await replaceServiceBinaryWithRollback(null, targetDir, targetExe)
    } else {
      await rm(targetDir, { recursive: true, force: true })
      const exeName = exeFileName('run')
      const taskExe = path.join(taskDir(), exeName)
      const bundledExe = path.join(resourcesFilesDir(), exeName)
      if (existsSync(taskExe) && existsSync(bundledExe)) {
        await atomicCopyFile(bundledExe, taskExe)
      }
    }

    const localManifest = await readLocalManifest()
    delete localManifest.components[component]
    await writeLocalManifest(localManifest)

    const bundledManifest = await readBundledManifest()
    return await buildComponentState(component, localManifest, undefined, bundledManifest)
  })
}
