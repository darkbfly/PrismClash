import { ChildProcess, execFile, spawn } from 'child_process'
import { createInterface } from 'readline'
import os from 'os'
import { promisify } from 'util'
import { rm } from 'fs/promises'
import { existsSync } from 'fs'
import axios from 'axios'
import WebSocket from 'ws'
import { mainWindow } from '..'
import {
  getAppConfig,
  getOverrideConfig,
  getPortInstances,
  getProfileItem
} from '../config'
import { systemCoreOnlyBuild } from '../../shared/build-flags'
import { instanceIpcPath, instanceWorkDir, mihomoCorePath } from '../utils/dirs'
import { appendAppLog } from '../utils/log'
import { removeInstanceAxios } from './mihomoApi'
import { generateProfileForInstance } from './factory'
import { stopChildProcess } from './process-control'
import {
  createCoreEnvironment,
  createProviderInitializationTracker,
  isControllerListenError,
  isControllerReadyLog
} from './startup-chain'

interface InstanceRuntime {
  config: PortInstanceConfig
  runtimeConfig?: MihomoConfig
  child?: ChildProcess
  trafficWs?: WebSocket
  up: number
  down: number
  memoryBytes?: number
  cpuPercent?: number
  status: InstanceRuntimeState
  pid?: number
  error?: string
  logs: string[]
  stopping: boolean
  retryCount: number
  restartTimer?: NodeJS.Timeout
  configFingerprint: string
}

const ctlParam = process.platform === 'win32' ? '-ext-ctl-pipe' : '-ext-ctl-unix'
const execFileAsync = promisify(execFile)
const maxInstanceLogLines = 200
const maxRestartRetries = 3
const metricsSampleIntervalMs = 2000
const instances = new Map<string, InstanceRuntime>()
const pendingOps = new Map<string, Promise<void>>()
const prevCpuSamples = new Map<number, { cpuSec: number; timeMs: number }>()
let lastMetricsSampleAt = 0
let metricsSampling = false
let runtimeChangeListener: (() => void) | null = null

async function fetchProcessMetrics(
  pids: number[]
): Promise<Map<number, { memoryBytes: number; cpuSec: number }>> {
  const result = new Map<number, { memoryBytes: number; cpuSec: number }>()
  if (pids.length === 0) return result

  if (process.platform === 'win32') {
    const idList = pids.join(',')
    const psCmd = `Get-Process -Id ${idList} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,CPU | ConvertTo-Json -Compress`
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { windowsHide: true, timeout: 4000 }
    )
    const trimmed = stdout.trim()
    if (!trimmed) return result
    const parsed = JSON.parse(trimmed) as
      | { Id?: number; WorkingSet64?: number; CPU?: number | null }
      | Array<{ Id?: number; WorkingSet64?: number; CPU?: number | null }>
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    for (const row of rows) {
      if (typeof row.Id !== 'number') continue
      result.set(row.Id, {
        memoryBytes: typeof row.WorkingSet64 === 'number' ? row.WorkingSet64 : 0,
        cpuSec: typeof row.CPU === 'number' ? row.CPU : 0
      })
    }
    return result
  }

  const { stdout } = await execFileAsync('ps', ['-o', 'pid=,rss=,cputimes=', '-p', pids.join(',')], {
    timeout: 4000
  })
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 3) continue
    const pid = Number(parts[0])
    const rssKb = Number(parts[1])
    const cpuSec = Number(parts[2])
    if (Number.isFinite(pid) && pid > 0) {
      result.set(pid, {
        memoryBytes: Number.isFinite(rssKb) ? rssKb * 1024 : 0,
        cpuSec: Number.isFinite(cpuSec) ? cpuSec : 0
      })
    }
  }
  return result
}

function scheduleMetricsSample(): void {
  const now = Date.now()
  if (metricsSampling || now - lastMetricsSampleAt < metricsSampleIntervalMs) {
    return
  }
  const activeRuntimes: Array<{ rt: InstanceRuntime; pid: number }> = []
  for (const rt of instances.values()) {
    if (rt.status === 'running' && rt.pid) {
      activeRuntimes.push({ rt, pid: rt.pid })
    } else {
      rt.memoryBytes = undefined
      rt.cpuPercent = undefined
    }
  }
  if (activeRuntimes.length === 0) {
    prevCpuSamples.clear()
    return
  }

  metricsSampling = true
  lastMetricsSampleAt = now
  const pids = activeRuntimes.map((item) => item.pid)
  const cpuCount = Math.max(1, os.cpus().length)

  void fetchProcessMetrics(pids)
    .then((metricsMap) => {
      const sampleTime = Date.now()
      const activePidSet = new Set(pids)
      for (const pid of prevCpuSamples.keys()) {
        if (!activePidSet.has(pid)) {
          prevCpuSamples.delete(pid)
        }
      }
      for (const { rt, pid } of activeRuntimes) {
        if (rt.pid !== pid || rt.status !== 'running') continue
        const metric = metricsMap.get(pid)
        if (!metric) continue
        rt.memoryBytes = metric.memoryBytes
        const prev = prevCpuSamples.get(pid)
        if (prev && sampleTime > prev.timeMs && metric.cpuSec >= prev.cpuSec) {
          const elapsedSec = (sampleTime - prev.timeMs) / 1000
          const rawPct = ((metric.cpuSec - prev.cpuSec) / (elapsedSec * cpuCount)) * 100
          rt.cpuPercent = Math.min(100, Math.max(0, Math.round(rawPct * 10) / 10))
        } else if (!prev) {
          rt.cpuPercent = 0
        }
        prevCpuSamples.set(pid, { cpuSec: metric.cpuSec, timeMs: sampleTime })
      }
    })
    .catch(() => {
      // Ignore transient metric query errors.
    })
    .finally(() => {
      metricsSampling = false
    })
}

export function setInstanceRuntimeChangeListener(listener: (() => void) | null): void {
  runtimeChangeListener = listener
}

function buildConfigFingerprint(inst: PortInstanceConfig): string {
  return JSON.stringify({
    port: inst.port,
    listen: inst.listen || '127.0.0.1',
    profileId: inst.profileId,
    overrideIds: inst.overrideIds || [],
    useProfileOverrides: inst.useProfileOverrides !== false
  })
}

function emitStatusUpdate(): void {
  try {
    mainWindow?.webContents.send('portInstancesStatusUpdated', listInstanceStatuses())
  } catch {
    // ignore
  }
  runtimeChangeListener?.()
}

function pushInstanceLog(rt: InstanceRuntime, line: string): void {
  const trimmed = line.trimEnd()
  if (!trimmed) return
  rt.logs.push(trimmed)
  if (rt.logs.length > maxInstanceLogLines) {
    rt.logs.splice(0, rt.logs.length - maxInstanceLogLines)
  }
}

function serializeInstanceOp(id: string, task: () => Promise<void>): Promise<void> {
  const prev = pendingOps.get(id) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(task)
  pendingOps.set(id, next)
  return next.finally(() => {
    if (pendingOps.get(id) === next) {
      pendingOps.delete(id)
    }
  })
}

async function waitForInstanceController(instanceId: string, timeoutMs = 5000): Promise<void> {
  const client = axios.create({
    baseURL: 'http://localhost',
    socketPath: instanceIpcPath(instanceId),
    timeout: 2000
  })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await client.get('/version')
      return
    } catch {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100)
      })
    }
  }
  throw new Error('辅助实例控制管道未就绪')
}

async function resolveCoreBinary(core: AppConfig['core']): Promise<string> {
  try {
    return mihomoCorePath(core)
  } catch (error) {
    if (core === 'system' && !systemCoreOnlyBuild) {
      return mihomoCorePath('mihomo')
    }
    throw error
  }
}

function closeInstanceTrafficStream(rt: InstanceRuntime): void {
  const ws = rt.trafficWs
  rt.trafficWs = undefined
  rt.up = 0
  rt.down = 0
  if (ws) {
    ws.removeAllListeners()
    ws.on('error', () => {})
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close()
    }
  }
}

function startInstanceTrafficStream(rt: InstanceRuntime): void {
  closeInstanceTrafficStream(rt)
  const ipcPath = instanceIpcPath(rt.config.id)
  const ws = new WebSocket(`ws+unix:${ipcPath}:/traffic`)
  rt.trafficWs = ws

  ws.on('message', (data) => {
    try {
      const json = JSON.parse(data.toString()) as { up?: number; down?: number }
      rt.up = typeof json.up === 'number' ? json.up : 0
      rt.down = typeof json.down === 'number' ? json.down : 0
    } catch {
      // ignore malformed frame
    }
  })

  ws.on('close', () => {
    if (rt.trafficWs === ws) {
      rt.trafficWs = undefined
      rt.up = 0
      rt.down = 0
      if (!rt.stopping && rt.status === 'running') {
        setTimeout(() => {
          if (!rt.stopping && rt.status === 'running' && !rt.trafficWs) {
            startInstanceTrafficStream(rt)
          }
        }, 1000)
      }
    }
  })

  ws.on('error', () => {
    ws.close()
  })
}

async function startInstanceInternal(config: PortInstanceConfig): Promise<void> {
  await stopInstanceInternal(config.id)

  const appConfig = await getAppConfig()
  const {
    core = 'mihomo',
    mihomoCpuPriority = 'PRIORITY_NORMAL',
    disableLoopbackDetector = false,
    disableEmbedCA = false,
    disableSystemCA = false,
    disableNftables = false,
    safePaths = []
  } = appConfig

  const rt: InstanceRuntime = {
    config,
    up: 0,
    down: 0,
    status: 'starting',
    logs: instances.get(config.id)?.logs ?? [],
    stopping: false,
    retryCount: 0,
    configFingerprint: buildConfigFingerprint(config)
  }
  instances.set(config.id, rt)
  emitStatusUpdate()

  try {
    const corePath = await resolveCoreBinary(core)
    const runtimeConfig = await generateProfileForInstance(config)
    rt.runtimeConfig = runtimeConfig

    const workDir = instanceWorkDir(config.id)
    const ipcPath = instanceIpcPath(config.id)
    const args = ['-d', workDir, ctlParam, ipcPath]
    const env = createCoreEnvironment({
      disableLoopbackDetector,
      disableEmbedCA,
      disableSystemCA,
      disableNftables,
      safePaths
    })

    const providerTracker = createProviderInitializationTracker(runtimeConfig)
    const child = spawn(corePath, args, { env })
    rt.child = child
    rt.pid = child.pid

    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority[mihomoCpuPriority])
      } catch {
        // ignore priority errors
      }
    }

    let initialized = false
    let startupErrors = ''

    await new Promise<void>((resolve, reject) => {
      if (!child.stdout) {
        reject(new Error('实例进程标准输出不可用'))
        return
      }

      const lines = createInterface({ input: child.stdout })
      const stderrLines = child.stderr ? createInterface({ input: child.stderr }) : null
      let controllerReady = false
      let providersReady = false
      let finishing = false

      const cleanupReaders = (): void => {
        lines.close()
        stderrLines?.close()
      }

      stderrLines?.on('line', (line) => {
        pushInstanceLog(rt, line)
        if (!initialized) {
          startupErrors = `${startupErrors}\n${line}`.slice(-4096)
        }
      })

      child.once('error', (err) => {
        cleanupReaders()
        reject(err)
      })

      child.once('close', (code, signal) => {
        cleanupReaders()
        if (!initialized) {
          reject(new Error(`进程提前退出 (code=${code}, signal=${signal})${startupErrors ? `\n${startupErrors.trim()}` : ''}`))
        }
      })

      lines.on('line', (line) => {
        pushInstanceLog(rt, line)
        if (!initialized) {
          if (isControllerListenError(line)) {
            reject(new Error(`控制器监听错误：${line}`))
            return
          }
          if (line.includes('Parse config error:')) {
            reject(new Error(`配置解析失败：${line}`))
            return
          }
          providerTracker.track(line)
          providersReady ||= providerTracker.isReady(line)
          controllerReady ||= isControllerReadyLog(line)

          if (controllerReady && providersReady && !finishing) {
            finishing = true
            waitForInstanceController(config.id)
              .then(() => {
                initialized = true
                resolve()
              })
              .catch(reject)
          }
        }
      })
    })

    if (rt.stopping || rt.child !== child) {
      await stopChildProcess(child)
      return
    }

    rt.status = 'running'
    rt.error = undefined
    startInstanceTrafficStream(rt)
    if (config.defaultProxy) {
      try {
        const client = axios.create({
          baseURL: 'http://localhost',
          socketPath: instanceIpcPath(config.id),
          timeout: 5000
        })
        let targetGroup = config.defaultGroup
        if (!targetGroup) {
          const proxyGroups = (runtimeConfig['proxy-groups'] ?? []) as Array<{
            name: string
            type?: string
            proxies?: string[]
          }>
          const matched = proxyGroups.find(
            (g) =>
              (!g.type || g.type.toLowerCase() === 'select') &&
              Array.isArray(g.proxies) &&
              g.proxies.includes(config.defaultProxy!)
          )
          targetGroup = matched?.name || 'GLOBAL'
        }
        await client.put(`/proxies/${encodeURIComponent(targetGroup)}`, {
          name: config.defaultProxy
        })
      } catch (err) {
        await appendAppLog(
          `[InstanceManager]: apply default proxy for ${config.id} failed: ${err}\n`
        ).catch(() => {})
      }
    }
    emitStatusUpdate()

    child.once('close', (code, signal) => {
      if (rt.child !== child) return
      rt.child = undefined
      rt.pid = undefined
      if (rt.stopping) {
        rt.status = 'stopped'
        emitStatusUpdate()
        return
      }

      const msg = `实例「${rt.config.name}」异常退出 (code=${code}, signal=${signal})`
      void appendAppLog(`[InstanceManager]: ${msg}\n`).catch(() => {})
      if (rt.retryCount < maxRestartRetries) {
        rt.retryCount++
        rt.status = 'starting'
        rt.error = msg
        emitStatusUpdate()
        if (rt.restartTimer) {
          clearTimeout(rt.restartTimer)
        }
        rt.restartTimer = setTimeout(() => {
          rt.restartTimer = undefined
          if (rt.stopping) return
          void serializeInstanceOp(config.id, async () => {
            if (rt.stopping) return
            const latest = (await getPortInstances()).find((i) => i.id === config.id)
            if (latest?.enabled) {
              await startInstanceInternal(latest)
            }
          }).catch(() => {})
        }, 1000)
      } else {
        rt.status = 'error'
        rt.error = msg
        emitStatusUpdate()
      }
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (rt.child) {
      await stopChildProcess(rt.child)
      rt.child = undefined
      rt.pid = undefined
    }
    rt.status = 'error'
    rt.error = message
    await appendAppLog(`[InstanceManager]: start ${config.id} failed: ${message}\n`).catch(() => {})
    emitStatusUpdate()
    throw error
  }
}

async function stopInstanceInternal(id: string): Promise<void> {
  const rt = instances.get(id)
  if (!rt) return
  rt.stopping = true
  if (rt.restartTimer) {
    clearTimeout(rt.restartTimer)
    rt.restartTimer = undefined
  }
  closeInstanceTrafficStream(rt)
  const child = rt.child
  if (rt.pid) {
    prevCpuSamples.delete(rt.pid)
  }
  rt.child = undefined
  rt.pid = undefined
  rt.memoryBytes = undefined
  rt.cpuPercent = undefined
  if (child) {
    await stopChildProcess(child)
  }
  rt.status = 'stopped'
  rt.error = undefined
  emitStatusUpdate()
}

export function listInstanceStatuses(): PortInstanceRuntime[] {
  scheduleMetricsSample()
  return Array.from(instances.values()).map((rt) => ({
    id: rt.config.id,
    status: rt.status,
    pid: rt.pid,
    port: rt.config.port,
    listen: rt.config.listen || '127.0.0.1',
    up: rt.up,
    down: rt.down,
    memoryBytes: rt.memoryBytes,
    cpuPercent: rt.cpuPercent,
    error: rt.error
  }))
}

export function getInstanceRuntimeConfig(id: string): MihomoConfig | undefined {
  return instances.get(id)?.runtimeConfig
}

export function getInstanceLogs(id: string): string[] {
  return [...(instances.get(id)?.logs ?? [])]
}

export function getRunningInstancePids(): number[] {
  const pids: number[] = []
  for (const rt of instances.values()) {
    if (rt.pid && (rt.status === 'running' || rt.status === 'starting')) {
      pids.push(rt.pid)
    }
  }
  return pids
}

export async function getEnabledInstancePorts(): Promise<number[]> {
  const list = await getPortInstances()
  return list.filter((i) => i.enabled).map((i) => i.port)
}

export async function startInstance(id: string): Promise<void> {
  await serializeInstanceOp(id, async () => {
    const target = (await getPortInstances()).find((item) => item.id === id)
    if (!target) {
      throw new Error(`端口实例不存在：${id}`)
    }
    await startInstanceInternal(target)
  })
}

export async function stopInstance(id: string): Promise<void> {
  await serializeInstanceOp(id, () => stopInstanceInternal(id))
}

export async function restartInstance(id: string): Promise<void> {
  await startInstance(id)
}

export async function removeInstanceRuntime(id: string): Promise<void> {
  await stopInstance(id)
  instances.delete(id)
  removeInstanceAxios(id)
  const dir = instanceWorkDir(id)
  if (existsSync(dir)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  emitStatusUpdate()
}

export async function syncAllInstances(): Promise<void> {
  const configured = await getPortInstances()
  const configuredMap = new Map(configured.map((item) => [item.id, item]))

  // Stop removed or disabled instances first to free ports before starting updated ones.
  const stopTasks: Promise<void>[] = []
  for (const [id, rt] of instances.entries()) {
    const next = configuredMap.get(id)
    if (!next) {
      stopTasks.push(removeInstanceRuntime(id))
    } else if (!next.enabled) {
      rt.config = next
      stopTasks.push(stopInstance(id))
    } else if (
      rt.status === 'running' &&
      rt.configFingerprint !== buildConfigFingerprint(next)
    ) {
      stopTasks.push(stopInstance(id))
    } else {
      rt.config = next
    }
  }
  await Promise.all(stopTasks)

  const startTasks: Promise<void>[] = []
  for (const inst of configured) {
    if (!inst.enabled) {
      if (!instances.has(inst.id)) {
        instances.set(inst.id, {
          config: inst,
          up: 0,
          down: 0,
          status: 'stopped',
          logs: [],
          stopping: false,
          retryCount: 0,
          configFingerprint: buildConfigFingerprint(inst)
        })
      }
      continue
    }
    const rt = instances.get(inst.id)
    const fp = buildConfigFingerprint(inst)
    if (!rt || rt.status !== 'running' || rt.configFingerprint !== fp) {
      startTasks.push(
        serializeInstanceOp(inst.id, () => startInstanceInternal(inst)).catch(() => {
          // Error is already captured in runtime status and logs.
        })
      )
    }
  }
  await Promise.all(startTasks)
  emitStatusUpdate()
}

export async function stopAllInstances(): Promise<void> {
  const ids = Array.from(instances.keys())
  await Promise.all(ids.map((id) => stopInstance(id)))
}

export async function reloadInstancesForProfile(profileId: string): Promise<void> {
  const list = await getPortInstances()
  const targets = list.filter((item) => item.enabled && item.profileId === profileId)
  await Promise.all(
    targets.map((item) =>
      serializeInstanceOp(item.id, () => startInstanceInternal(item)).catch(() => {})
    )
  )
}

export async function reloadInstancesForOverride(overrideId: string): Promise<void> {
  const [list, overrideConfig] = await Promise.all([getPortInstances(), getOverrideConfig()])
  const isGlobal = Boolean(overrideConfig.items?.find((o) => o.id === overrideId)?.global)

  const targets: PortInstanceConfig[] = []
  for (const inst of list) {
    if (!inst.enabled) continue
    if (inst.overrideIds?.includes(overrideId)) {
      targets.push(inst)
      continue
    }
    if (inst.useProfileOverrides !== false) {
      if (isGlobal) {
        targets.push(inst)
        continue
      }
      const profile = await getProfileItem(inst.profileId)
      if (profile?.override?.includes(overrideId)) {
        targets.push(inst)
      }
    }
  }

  await Promise.all(
    targets.map((item) =>
      serializeInstanceOp(item.id, () => startInstanceInternal(item)).catch(() => {})
    )
  )
}
