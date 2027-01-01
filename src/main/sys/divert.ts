import { ChildProcess, execFile, spawn } from 'child_process'
import { createInterface } from 'readline'
import crypto from 'crypto'
import { existsSync } from 'fs'
import { readFile, rm } from 'fs/promises'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import axios, { type AxiosInstance } from 'axios'
import { isRunningAsAdmin } from '@uruhalushia/sparkle-native'
import { mainWindow } from '..'
import { getControledMihomoConfig, getPortInstances, getProcessDivertConfig, saveProcessDivertConfig } from '../config'
import { getPrimaryCorePid } from '../core/manager'
import { getRunningInstancePids, setInstanceRuntimeChangeListener } from '../core/instanceManager'
import { stopChildProcess } from '../core/process-control'
import { resolveNativeBinaryPath } from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import { showNotification } from '../utils/notification'
import {
  registerNativeMetricsProvider,
  sharedProcessMetricsSampler,
  type RawProcessMetric
} from '../utils/processMetrics'

const execFileAsync = promisify(execFile)

interface FlowOwnerInfo {
  process: string
  processPath: string
  pid: number
  ruleId?: string
  ruleName?: string
}

interface SidecarRuntime {
  child?: ChildProcess
  client: AxiosInstance
  pid: number
  token: string
  elevated: boolean
}

let runtime: SidecarRuntime | null = null
let opQueue: Promise<void> = Promise.resolve()
let lastError: string | undefined
let cachedFlowOwners: Record<string, FlowOwnerInfo> = {}
let lastFlowOwnersAt = 0
let inflightFlowOwners: Promise<Record<string, FlowOwnerInfo>> | null = null

const DIVERT_NOTIFY_ID = 'windivert-guard'
const DIVERT_HEALTH_INTERVAL_MS = 5000
const DIVERT_HEALTH_TIMEOUT_MS = 5000
const DIVERT_HEALTH_FAIL_THRESHOLD = 2
const DIVERT_HEALTHY_RESET_MS = 30000
const DIVERT_RESTART_BACKOFF_MS = [1000, 3000, 10000, 30000]
const DIVERT_NOTIFY_COOLDOWN_MS = 15000

let healthTimer: NodeJS.Timeout | null = null
let recoveryTimer: NodeJS.Timeout | null = null
let recoveryAttempts = 0
let consecutiveHealthFailures = 0
let lastHealthySince = 0
let lastFailureNotifyAt = 0
let lastFailureNotifyKey = ''
let recoveryInFlight = false
let stoppingIntentional = false

function serializeDivertOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = opQueue.catch(() => {}).then(fn)
  opQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function divertBinaryPath(): string {
  return resolveNativeBinaryPath('divert')
}

let cachedIsAdmin: boolean | null = null

function checkIsAdmin(): boolean {
  if (process.platform !== 'win32') return false
  if (cachedIsAdmin !== null) return cachedIsAdmin
  try {
    cachedIsAdmin = isRunningAsAdmin()
  } catch {
    cachedIsAdmin = false
  }
  return cachedIsAdmin
}

export function isDivertAvailable(): boolean {
  return process.platform === 'win32' && existsSync(divertBinaryPath())
}

function emitStatus(status: ProcessDivertStatus): void {
  try {
    mainWindow?.webContents.send('processDivertStatusUpdated', status)
  } catch {
    // ignore
  }
}

function clearRecoveryTimer(): void {
  if (recoveryTimer) {
    clearTimeout(recoveryTimer)
    recoveryTimer = null
  }
}

function stopHealthWatch(): void {
  if (healthTimer) {
    clearInterval(healthTimer)
    healthTimer = null
  }
}

function startHealthWatch(): void {
  if (healthTimer || process.platform !== 'win32') return
  healthTimer = setInterval(() => {
    void checkDivertHealth()
  }, DIVERT_HEALTH_INTERVAL_MS)
  healthTimer.unref?.()
}

function resetRecoveryState(): void {
  clearRecoveryTimer()
  recoveryAttempts = 0
  consecutiveHealthFailures = 0
  lastFailureNotifyKey = ''
}

function notifyDivertIssue(reason: string, willRestart: boolean, detail?: string): void {
  const now = Date.now()
  const key = `${willRestart ? 'retry' : 'stop'}:${reason}`
  if (key === lastFailureNotifyKey && now - lastFailureNotifyAt < DIVERT_NOTIFY_COOLDOWN_MS) {
    return
  }
  lastFailureNotifyKey = key
  lastFailureNotifyAt = now

  const suffix = willRestart ? '，正在尝试自动重启' : '，自动重启已停止，请检查驱动或安全软件'
  const body = detail ? `${reason}${suffix}\n${detail}` : `${reason}${suffix}`
  void showNotification({
    id: DIVERT_NOTIFY_ID,
    title: willRestart ? 'WinDivert 进程分流异常' : 'WinDivert 进程分流已停止',
    body,
    variant: willRestart ? 'warning' : 'danger'
  })
}

async function checkDivertHealth(): Promise<void> {
  const cur = runtime
  if (!cur || stoppingIntentional || recoveryInFlight) return

  try {
    const { data } = await cur.client.get<{
      running: boolean
      driverLoaded: boolean
      error?: string
    }>('/status', { params: { lite: '1' }, timeout: DIVERT_HEALTH_TIMEOUT_MS })

    if (runtime !== cur) return

    if (data.running && data.driverLoaded && !data.error) {
      consecutiveHealthFailures = 0
      if (lastHealthySince === 0) {
        lastHealthySince = Date.now()
      } else if (
        recoveryAttempts > 0 &&
        Date.now() - lastHealthySince >= DIVERT_HEALTHY_RESET_MS
      ) {
        recoveryAttempts = 0
        lastFailureNotifyKey = ''
      }
      return
    }

    lastHealthySince = 0
    consecutiveHealthFailures++
    if (consecutiveHealthFailures < DIVERT_HEALTH_FAIL_THRESHOLD) {
      return
    }
    consecutiveHealthFailures = 0
    const reason = !data.driverLoaded
      ? 'WinDivert 驱动未加载或已断开'
      : data.error
        ? `WinDivert 运行报错：${data.error}`
        : 'WinDivert 引擎意外停止'
    scheduleDivertRecovery(cur, reason)
  } catch (error) {
    if (runtime !== cur) return
    lastHealthySince = 0
    consecutiveHealthFailures++
    const msg = error instanceof Error ? error.message : String(error)
    if (consecutiveHealthFailures < DIVERT_HEALTH_FAIL_THRESHOLD) {
      void appendAppLog(
        `[Divert]: health check transient failure (${consecutiveHealthFailures}/${DIVERT_HEALTH_FAIL_THRESHOLD}): ${msg}\n`
      ).catch(() => {})
      return
    }
    consecutiveHealthFailures = 0
    scheduleDivertRecovery(cur, `WinDivert Sidecar 失去响应（${msg}）`)
  }
}

function scheduleDivertRecovery(failedSidecar: SidecarRuntime | null, reason: string): void {
  if (stoppingIntentional || recoveryInFlight || recoveryTimer) return
  if (failedSidecar && runtime !== null && runtime !== failedSidecar) return

  // 先标记当前 runtime 失效，避免重复触发
  if (failedSidecar && runtime === failedSidecar) {
    runtime = null
    stopHealthWatch()
  }
  lastError = reason
  lastHealthySince = 0

  void appendAppLog(`[Divert]: health alert: ${reason}\n`).catch(() => {})
  void getDivertStatus().then(emitStatus).catch(() => {})

  void (async () => {
    const cfg = await getProcessDivertConfig().catch(() => null)
    if (!cfg?.enabled || stoppingIntentional) return
    const mihomoCfg = await getControledMihomoConfig().catch(() => null)
    if (mihomoCfg?.tun?.enable) return

    if (recoveryAttempts >= DIVERT_RESTART_BACKOFF_MS.length) {
      notifyDivertIssue(reason, false, `已连续自动重启 ${recoveryAttempts} 次仍失败`)
      return
    }

    const attempt = recoveryAttempts + 1
    const delayMs = DIVERT_RESTART_BACKOFF_MS[recoveryAttempts]
    recoveryAttempts = attempt

    notifyDivertIssue(reason, true, `第 ${attempt}/${DIVERT_RESTART_BACKOFF_MS.length} 次重连（${Math.round(delayMs / 1000)}s 后）`)

    recoveryTimer = setTimeout(() => {
      recoveryTimer = null
      void runDivertRecovery()
    }, delayMs)
    recoveryTimer.unref?.()
  })()
}

async function runDivertRecovery(): Promise<void> {
  if (stoppingIntentional || recoveryInFlight) return
  recoveryInFlight = true
  let nextFailure: { sidecar: SidecarRuntime | null; reason: string } | null = null
  try {
    const cfg = await getProcessDivertConfig().catch(() => null)
    if (!cfg?.enabled || stoppingIntentional) return

    // 先清理可能残留的异常 Sidecar 再重新拉起
    stoppingIntentional = true
    try {
      await stopSidecarInternal()
    } finally {
      stoppingIntentional = false
    }
    const status = await syncDivertFromConfig()
    if (status.running && status.driverLoaded && !status.error) {
      void appendAppLog(`[Divert]: auto-restarted successfully (attempt=${recoveryAttempts})\n`).catch(() => {})
      void showNotification({
        id: DIVERT_NOTIFY_ID,
        title: 'WinDivert 进程分流已自动恢复',
        body: '驱动与分流引擎已重新加载',
        variant: 'success'
      })
    } else {
      nextFailure = {
        sidecar: runtime,
        reason:
          status.error || (!status.driverLoaded ? 'WinDivert 驱动未加载' : 'WinDivert 引擎未运行')
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    // 提权取消时 syncDivertFromConfig 已关闭开关，不再重试
    if (msg.includes('管理员提权被取消')) {
      resetRecoveryState()
      return
    }
    nextFailure = {
      sidecar: null,
      reason: `WinDivert 自动重启失败：${msg}`
    }
  } finally {
    recoveryInFlight = false
  }
  if (nextFailure && !stoppingIntentional) {
    scheduleDivertRecovery(nextFailure.sidecar, nextFailure.reason)
  }
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''")
}

async function waitForReadyFile(
  readyFile: string,
  timeoutMs = 15000
): Promise<{ addr: string; pid: number }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      try {
        const raw = await readFile(readyFile, 'utf8')
        const parsed = JSON.parse(raw) as { addr?: string; pid?: number }
        if (parsed.addr && typeof parsed.pid === 'number' && parsed.pid > 0) {
          return { addr: parsed.addr, pid: parsed.pid }
        }
      } catch {
        // 文件可能仍在写入，稍后重试
      }
    }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error('WinDivert Sidecar 提权启动超时，请检查是否被安全软件拦截或取消了 UAC 授权')
}

async function spawnElevatedSidecar(binPath: string): Promise<SidecarRuntime> {
  const token = crypto.randomBytes(24).toString('hex')
  const readyFile = path.join(
    os.tmpdir(),
    `prismclash-divert-ready-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`
  )
  const args = [
    '--listen',
    '127.0.0.1:0',
    '--parent-pid',
    String(process.pid),
    '--token',
    token,
    '--ready-file',
    readyFile,
    '--elevated'
  ]
  const psArgs = args.map((a) => `'${escapePsSingleQuoted(a)}'`).join(', ')
  const cmd = `Start-Process -FilePath '${escapePsSingleQuoted(binPath)}' -ArgumentList @(${psArgs}) -WorkingDirectory '${escapePsSingleQuoted(path.dirname(binPath))}' -Verb RunAs -WindowStyle Hidden`

  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', cmd],
      { windowsHide: true, timeout: 60000 }
    )
  } catch (e) {
    throw new Error(`管理员提权被取消或失败：${e instanceof Error ? e.message : String(e)}`)
  }

  let ready: { addr: string; pid: number }
  try {
    ready = await waitForReadyFile(readyFile, 15000)
  } finally {
    await rm(readyFile, { force: true }).catch(() => {})
  }

  const client = axios.create({
    baseURL: `http://${ready.addr}`,
    headers: { 'X-PrismClash-Token': token },
    timeout: 5000
  })

  const sidecar: SidecarRuntime = {
    client,
    pid: ready.pid,
    token,
    elevated: true
  }
  runtime = sidecar
  lastHealthySince = 0
  startHealthWatch()
  void appendAppLog(`[Divert]: elevated sidecar started (pid=${ready.pid})\n`).catch(() => {})
  return sidecar
}

async function spawnSidecar(): Promise<SidecarRuntime> {
  const binPath = divertBinaryPath()
  if (!existsSync(binPath)) {
    throw new Error(`未找到 WinDivert Sidecar：${binPath}`)
  }

  if (!checkIsAdmin()) {
    return await spawnElevatedSidecar(binPath)
  }

  const token = crypto.randomBytes(24).toString('hex')
  const child = spawn(
    binPath,
    ['--listen', '127.0.0.1:0', '--parent-pid', String(process.pid), '--token', token],
    {
      cwd: path.dirname(binPath),
      windowsHide: true
    }
  )

  let ready: { addr: string; pid: number }
  try {
    ready = await new Promise<{ addr: string; pid: number }>((resolve, reject) => {
      if (!child.stdout) {
        reject(new Error('WinDivert Sidecar 标准输出不可用'))
        return
      }
      let settled = false
      const lines = createInterface({ input: child.stdout })
      let stderrBuf = ''
      const onStderr = (chunk: Buffer): void => {
        stderrBuf = `${stderrBuf}${chunk.toString()}`.slice(-2048)
      }
      child.stderr?.on('data', onStderr)

      const timer = setTimeout(() => {
        finishReject(new Error('WinDivert Sidecar 启动超时'))
      }, 8000)

      const cleanup = (): void => {
        clearTimeout(timer)
        lines.close()
        child.stderr?.off('data', onStderr)
      }

      const finishReject = (err: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      child.once('error', (err) => {
        finishReject(err)
      })

      child.once('close', (code, signal) => {
        finishReject(
          new Error(
            `WinDivert Sidecar 意外退出 (code=${code}, signal=${signal})${stderrBuf ? `\n${stderrBuf.trim()}` : ''}`
          )
        )
      })

      lines.on('line', (line) => {
        if (settled) return
        if (line.startsWith('READY ')) {
          try {
            const parsed = JSON.parse(line.slice(6)) as { addr: string; pid: number }
            settled = true
            cleanup()
            resolve(parsed)
          } catch (err) {
            finishReject(err)
          }
        }
      })
    })
  } catch (error) {
    await stopChildProcess(child)
    throw error
  }

  const client = axios.create({
    baseURL: `http://${ready.addr}`,
    headers: { 'X-PrismClash-Token': token },
    timeout: 5000
  })

  const sidecar: SidecarRuntime = {
    child,
    client,
    pid: ready.pid,
    token,
    elevated: false
  }

  child.stderr?.on('data', (chunk) => {
    void appendAppLog(`[Divert]: ${chunk.toString()}`).catch(() => {})
  })

  child.once('close', (code, signal) => {
    if (runtime === sidecar) {
      runtime = null
      stopHealthWatch()
      if (!stoppingIntentional) {
        scheduleDivertRecovery(
          null,
          `WinDivert Sidecar 意外退出 (code=${code}, signal=${signal})`
        )
      } else {
        void getDivertStatus().then(emitStatus).catch(() => {})
      }
    }
  })

  runtime = sidecar
  lastHealthySince = 0
  startHealthWatch()
  return sidecar
}

async function buildPayload(cfg: ProcessDivertConfig) {
  const [mihomoCfg, instances] = await Promise.all([getControledMihomoConfig(), getPortInstances()])
  const excludedPids = new Set<number>([process.pid])
  const primaryPid = getPrimaryCorePid()
  if (primaryPid) excludedPids.add(primaryPid)
  for (const pid of getRunningInstancePids()) {
    excludedPids.add(pid)
  }

  const excludedPorts = new Set<number>()
  for (const key of ['mixed-port', 'port', 'socks-port', 'redir-port', 'tproxy-port'] as const) {
    const p = mihomoCfg[key]
    if (typeof p === 'number' && p > 0 && p <= 65535) {
      excludedPorts.add(p)
    }
  }
  for (const inst of instances) {
    if (inst.enabled && inst.port > 0) {
      excludedPorts.add(inst.port)
    }
  }

  const defaultPort = mihomoCfg['mixed-port'] || 7890
  const rules = cfg.rules.map((r) => ({
    ...r,
    targetPort: r.action === 'proxy' ? (r.targetPort || defaultPort) : undefined
  }))

  return {
    enabled: cfg.enabled,
    bypassPrivateNetwork: cfg.bypassPrivateNetwork,
    dnsProxyEnabled: cfg.dnsProxyEnabled === true,
    dnsUpstreams: cfg.dnsUpstreams,
    excludedPids: Array.from(excludedPids),
    excludedPorts: Array.from(excludedPorts),
    rules
  }
}

async function stopSidecarInternal(): Promise<void> {
  stopHealthWatch()
  const cur = runtime
  runtime = null
  cachedFlowOwners = {}
  lastFlowOwnersAt = 0
  if (!cur) return

  try {
    await cur.client.post('/shutdown', undefined, { timeout: 1500 })
  } catch {
    // ignore
  }
  if (cur.child) {
    await stopChildProcess(cur.child)
  }
}

export async function getDivertStatus(): Promise<ProcessDivertStatus> {
  const available = isDivertAvailable()
  const isAdmin = checkIsAdmin()

  if (!available) {
    return {
      running: false,
      available: false,
      isAdmin,
      driverLoaded: false,
      error: process.platform === 'win32' ? '未找到 prismclash-divert.exe' : '仅支持 Windows 平台'
    }
  }

  if (!runtime) {
    sharedProcessMetricsSampler.clearSource('divert')
    return {
      running: false,
      available: true,
      isAdmin,
      driverLoaded: false,
      error: lastError
    }
  }

  try {
    const { data } = await runtime.client.get<{
      running: boolean
      driverLoaded: boolean
      sidecarPid: number
      tcpRelayPort?: number
      tcpRelayPort6?: number
      matchedPackets?: number
      activeUdpSessions?: number
      ruleStats?: Record<string, ProcessDivertRuleStat>
      error?: string
    }>('/status')

    const pidsToSample: number[] = []
    if (data.sidecarPid) pidsToSample.push(data.sidecarPid)
    if (data.ruleStats) {
      for (const st of Object.values(data.ruleStats)) {
        if (Array.isArray(st.matchedPids)) {
          for (const pid of st.matchedPids) {
            if (pid > 0) pidsToSample.push(pid)
          }
        }
      }
    }
    sharedProcessMetricsSampler.scheduleSource('divert', pidsToSample)

    const sidecarMetric = sharedProcessMetricsSampler.get(data.sidecarPid)
    let enrichedRuleStats: Record<string, ProcessDivertRuleStat> | undefined
    if (data.ruleStats) {
      enrichedRuleStats = {}
      for (const [ruleId, st] of Object.entries(data.ruleStats)) {
        const matchedPids = Array.isArray(st.matchedPids) ? st.matchedPids : []
        let memSum = 0
        let cpuSum = 0
        let hasMetric = false
        for (const pid of matchedPids) {
          const m = sharedProcessMetricsSampler.get(pid)
          if (!m) continue
          hasMetric = true
          memSum += m.memoryBytes
          cpuSum += m.cpuPercent
        }
        enrichedRuleStats[ruleId] = {
          ...st,
          matchedPidCount: matchedPids.length,
          ...(hasMetric
            ? {
                memoryBytes: memSum,
                cpuPercent: Math.min(100, Math.round(cpuSum * 10) / 10)
              }
            : {})
        }
      }
    }

    return {
      running: Boolean(data.running),
      available: true,
      isAdmin,
      driverLoaded: Boolean(data.driverLoaded),
      sidecarPid: data.sidecarPid,
      memoryBytes: sidecarMetric?.memoryBytes,
      cpuPercent: sidecarMetric?.cpuPercent,
      tcpRelayPort: data.tcpRelayPort,
      tcpRelayPort6: data.tcpRelayPort6,
      matchedPackets: data.matchedPackets ?? 0,
      activeUdpSessions: data.activeUdpSessions ?? 0,
      ruleStats: enrichedRuleStats,
      error: data.error || lastError
    }
  } catch (error) {
    return {
      running: false,
      available: true,
      isAdmin,
      driverLoaded: false,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

export async function syncDivertFromConfig(): Promise<ProcessDivertStatus> {
  return await serializeDivertOp(async () => {
    if (process.platform !== 'win32') {
      return await getDivertStatus()
    }

    const [cfg, mihomoCfg] = await Promise.all([
      getProcessDivertConfig(),
      getControledMihomoConfig()
    ])

    if (!cfg.enabled) {
      lastError = undefined
      resetRecoveryState()
      stoppingIntentional = true
      try {
        await stopSidecarInternal()
      } finally {
        stoppingIntentional = false
      }
      const status = await getDivertStatus()
      emitStatus(status)
      return status
    }

    if (mihomoCfg.tun?.enable) {
      lastError = '虚拟网卡 (Tun) 已开启，已自动暂停 WinDivert 进程分流以避免环路'
      resetRecoveryState()
      stoppingIntentional = true
      try {
        await stopSidecarInternal()
      } finally {
        stoppingIntentional = false
      }
      const updated = await saveProcessDivertConfig({ ...cfg, enabled: false })
      void updated
      void showNotification({
        title: 'WinDivert 进程分流已关闭',
        body: lastError,
        variant: 'warning'
      })
      mainWindow?.webContents.send('appConfigUpdated')
      const status = await getDivertStatus()
      emitStatus(status)
      return status
    }

    try {
      if (!runtime) {
        await spawnSidecar()
      }
      const payload = await buildPayload(cfg)
      await runtime!.client.post('/config', payload)
      lastError = undefined
      const status = await getDivertStatus()
      emitStatus(status)
      return status
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.data) {
        const detail =
          typeof error.response.data === 'string'
            ? error.response.data.trim()
            : JSON.stringify(error.response.data)
        lastError = detail || error.message
      } else {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await stopSidecarInternal()
      // 提权被取消时自动回滚开关状态，避免后续反复弹 UAC
      if (lastError.includes('管理员提权被取消')) {
        await saveProcessDivertConfig({ ...cfg, enabled: false }).catch(() => {})
        mainWindow?.webContents.send('appConfigUpdated')
      }
      const status = await getDivertStatus()
      emitStatus(status)
      throw new Error(lastError)
    }
  })
}

export async function setDivertEnabled(enabled: boolean): Promise<ProcessDivertStatus> {
  const [cfg, mihomoCfg] = await Promise.all([
    getProcessDivertConfig(),
    getControledMihomoConfig()
  ])
  if (enabled && mihomoCfg.tun?.enable) {
    throw new Error('虚拟网卡 (Tun) 当前处于开启状态，请先关闭 Tun 再启用 WinDivert 进程分流')
  }
  resetRecoveryState()
  await saveProcessDivertConfig({ ...cfg, enabled })
  return await syncDivertFromConfig()
}

export async function stopDivert(): Promise<void> {
  await serializeDivertOp(async () => {
    resetRecoveryState()
    stoppingIntentional = true
    try {
      await stopSidecarInternal()
    } finally {
      stoppingIntentional = false
    }
    emitStatus(await getDivertStatus())
  })
}

export async function stopDivertForUpgrade(): Promise<boolean> {
  return await serializeDivertOp(async () => {
    const wasRunning = runtime !== null
    resetRecoveryState()
    stoppingIntentional = true
    try {
      await stopSidecarInternal()
    } finally {
      stoppingIntentional = false
    }
    emitStatus(await getDivertStatus())
    return wasRunning
  })
}

export async function restartDivertAfterUpgrade(wasRunning: boolean): Promise<void> {
  if (!wasRunning) {
    emitStatus(await getDivertStatus())
    return
  }
  await syncDivertFromConfig()
}

async function fetchMetricsViaDivert(
  pids: number[]
): Promise<Map<number, RawProcessMetric> | null> {
  if (!runtime) {
    return null
  }
  const res = await runtime.client.get<Record<string, { memoryBytes?: number; cpuSec?: number }>>(
    '/metrics',
    {
      params: { pids: pids.join(',') },
      timeout: 2000
    }
  )
  const out = new Map<number, RawProcessMetric>()
  const data = res.data
  if (data && typeof data === 'object') {
    for (const [key, val] of Object.entries(data)) {
      const pid = Number(key)
      if (!Number.isInteger(pid) || pid <= 0 || !val) continue
      out.set(pid, {
        memoryBytes: typeof val.memoryBytes === 'number' ? val.memoryBytes : 0,
        cpuSec: typeof val.cpuSec === 'number' ? val.cpuSec : 0
      })
    }
  }
  return out
}

function isLoopbackSource(ip?: string): boolean {
  if (!ip) return false
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

function needsDivertFlowAttribution(conn: ControllerConnectionDetail): boolean {
  if (!isLoopbackSource(conn.metadata?.sourceIP)) return false
  if (!conn.metadata?.sourcePort) return false
  const proc = (conn.metadata.process || '').trim().toLowerCase()
  return proc === '' || proc === 'prismclash-divert.exe' || proc === 'prismclash-divert'
}

async function fetchDivertFlowOwners(cur: SidecarRuntime): Promise<Record<string, FlowOwnerInfo>> {
  if (inflightFlowOwners) return inflightFlowOwners
  inflightFlowOwners = cur.client
    .get<Record<string, FlowOwnerInfo>>('/flow-owners', { timeout: 600 })
    .then((res) => {
      if (res.data && typeof res.data === 'object') {
        cachedFlowOwners = res.data
        lastFlowOwnersAt = Date.now()
      }
      return cachedFlowOwners
    })
    .catch(() => cachedFlowOwners)
    .finally(() => {
      inflightFlowOwners = null
    })
  return inflightFlowOwners
}

/**
 * 将经由 prismclash-divert.exe 转接的 Mihomo 回环连接还原为真实来源进程名与路径。
 */
export async function enrichMihomoConnectionsWithDivert(
  data: ControllerConnections
): Promise<ControllerConnections> {
  const cur = runtime
  if (process.platform !== 'win32' || !cur || !Array.isArray(data?.connections)) {
    return data
  }
  const candidates = data.connections.filter(needsDivertFlowAttribution)
  if (candidates.length === 0) {
    return data
  }

  let owners = cachedFlowOwners
  const stale = Date.now() - lastFlowOwnersAt > 400
  const hasMiss = candidates.some((c) => {
    const key = `${(c.metadata.network || 'tcp').toLowerCase()}:${c.metadata.sourcePort}`
    return !owners[key]
  })
  if (stale || hasMiss) {
    owners = await fetchDivertFlowOwners(cur)
  }

  for (const c of candidates) {
    const key = `${(c.metadata.network || 'tcp').toLowerCase()}:${c.metadata.sourcePort}`
    const owner = owners[key]
    if (!owner) continue
    if (owner.process) {
      c.metadata.process = owner.process
    }
    if (owner.processPath) {
      c.metadata.processPath = owner.processPath
    }
  }
  return data
}

export function initDivertWatchers(): void {
  if (process.platform === 'win32') {
    registerNativeMetricsProvider(fetchMetricsViaDivert)
  }
  setInstanceRuntimeChangeListener(() => {
    if (runtime) {
      void syncDivertFromConfig().catch(() => {})
    }
  })
}
