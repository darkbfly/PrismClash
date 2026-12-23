import { execFile } from 'child_process'
import os from 'os'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

export interface ProcessMetricSnapshot {
  memoryBytes: number
  cpuPercent: number
}

export interface RawProcessMetric {
  memoryBytes: number
  cpuSec: number
}

export type NativeMetricsProvider = (pids: number[]) => Promise<Map<number, RawProcessMetric> | null>

let nativeMetricsProvider: NativeMetricsProvider | null = null

export function registerNativeMetricsProvider(provider: NativeMetricsProvider | null): void {
  nativeMetricsProvider = provider
}

export async function fetchProcessMetrics(pids: number[]): Promise<Map<number, RawProcessMetric>> {
  const result = new Map<number, RawProcessMetric>()
  const uniquePids = Array.from(new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0)))
  if (uniquePids.length === 0) return result

  if (nativeMetricsProvider) {
    try {
      const nativeResult = await nativeMetricsProvider(uniquePids)
      if (nativeResult) {
        return nativeResult
      }
    } catch {
      // Fallback to PowerShell / ps if native sidecar metrics endpoint is unavailable.
    }
  }

  if (process.platform === 'win32') {
    const filterExpr = uniquePids.map((pid) => `IDProcess=${pid}`).join(' OR ')
    // 使用 WorkingSetPrivate（专用工作集）并按目标 PID 过滤 CIM，避免全系统进程枚举与共享 DLL 重复累加；
    // 个别瞬时进程未命中 CIM 时回退为 WorkingSet64。
    const psCmd =
      `$ws = @{}; ` +
      `Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "${filterExpr}" -Property IDProcess,WorkingSetPrivate -ErrorAction SilentlyContinue | ` +
      `ForEach-Object { $ws[[int]$_.IDProcess] = [int64]$_.WorkingSetPrivate }; ` +
      `Get-Process -Id ${uniquePids.join(',')} -ErrorAction SilentlyContinue | ` +
      `ForEach-Object { [PSCustomObject]@{ Id = $_.Id; MemoryBytes = if ($ws.ContainsKey($_.Id)) { $ws[$_.Id] } else { [int64]$_.WorkingSet64 }; CPU = $_.CPU } } | ` +
      `ConvertTo-Json -Compress`
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }
    )
    const trimmed = stdout.trim()
    if (!trimmed) return result
    const parsed = JSON.parse(trimmed) as
      | { Id?: number; MemoryBytes?: number; CPU?: number | null }
      | Array<{ Id?: number; MemoryBytes?: number; CPU?: number | null }>
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    for (const row of rows) {
      if (typeof row.Id !== 'number') continue
      result.set(row.Id, {
        memoryBytes: typeof row.MemoryBytes === 'number' ? row.MemoryBytes : 0,
        cpuSec: typeof row.CPU === 'number' ? row.CPU : 0
      })
    }
    return result
  }

  const { stdout } = await execFileAsync(
    'ps',
    ['-o', 'pid=,rss=,cputimes=', '-p', uniquePids.join(',')],
    { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }
  )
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

export class ProcessMetricsSampler {
  private readonly prevCpu = new Map<number, { cpuSec: number; timeMs: number }>()
  private readonly cache = new Map<number, ProcessMetricSnapshot>()
  private readonly sourcePids = new Map<string, number[]>()
  private lastSampleAt = 0
  private sampling = false
  private backgroundMode = false

  constructor(
    private readonly intervalMs = 2000,
    private readonly fallbackIntervalMs = 5000,
    private readonly backgroundIntervalMs = 15000
  ) {}

  setBackgroundMode(isBackground: boolean): void {
    this.backgroundMode = isBackground
  }

  private effectiveIntervalMs(): number {
    if (this.backgroundMode) return this.backgroundIntervalMs
    return nativeMetricsProvider ? this.intervalMs : this.fallbackIntervalMs
  }

  get(pid: number | undefined): ProcessMetricSnapshot | undefined {
    if (!pid || pid <= 0) return undefined
    return this.cache.get(pid)
  }

  clear(): void {
    this.prevCpu.clear()
    this.cache.clear()
    this.sourcePids.clear()
    this.lastSampleAt = 0
  }

  clearSource(source: string): void {
    this.sourcePids.delete(source)
    if (this.sourcePids.size === 0) {
      this.clear()
    }
  }

  scheduleSource(source: string, pids: number[]): void {
    const clean = pids.filter((pid) => Number.isInteger(pid) && pid > 0)
    if (clean.length === 0) {
      this.sourcePids.delete(source)
    } else {
      this.sourcePids.set(source, clean)
    }
    const merged: number[] = []
    for (const list of this.sourcePids.values()) {
      merged.push(...list)
    }
    this.schedule(merged)
  }

  schedule(pids: number[]): void {
    const now = Date.now()
    if (this.sampling || now - this.lastSampleAt < this.effectiveIntervalMs()) {
      return
    }
    const uniquePids = Array.from(new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0)))
    if (uniquePids.length === 0) {
      this.clear()
      return
    }

    this.sampling = true
    this.lastSampleAt = now
    const cpuCount = Math.max(1, os.cpus().length)

    void fetchProcessMetrics(uniquePids)
      .then((metricsMap) => {
        const sampleTime = Date.now()
        const activeSet = new Set(uniquePids)
        for (const pid of this.prevCpu.keys()) {
          if (!activeSet.has(pid)) {
            this.prevCpu.delete(pid)
            this.cache.delete(pid)
          }
        }
        for (const pid of uniquePids) {
          const metric = metricsMap.get(pid)
          if (!metric) {
            this.prevCpu.delete(pid)
            this.cache.delete(pid)
            continue
          }
          const prev = this.prevCpu.get(pid)
          let cpuPercent = 0
          if (prev && sampleTime > prev.timeMs && metric.cpuSec >= prev.cpuSec) {
            const elapsedSec = (sampleTime - prev.timeMs) / 1000
            const rawPct = ((metric.cpuSec - prev.cpuSec) / (elapsedSec * cpuCount)) * 100
            cpuPercent = Math.min(100, Math.max(0, Math.round(rawPct * 10) / 10))
          }
          this.prevCpu.set(pid, { cpuSec: metric.cpuSec, timeMs: sampleTime })
          this.cache.set(pid, { memoryBytes: metric.memoryBytes, cpuPercent })
        }
      })
      .catch(() => {
        // Ignore transient metric query errors.
      })
      .finally(() => {
        this.sampling = false
      })
  }
}

export const sharedProcessMetricsSampler = new ProcessMetricsSampler(2000)
