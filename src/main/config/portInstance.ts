import { getAppConfig, patchAppConfig } from './app'
import { getControledMihomoConfig } from './controledMihomo'

const VALID_LISTEN_HOSTS = new Set(['127.0.0.1', '0.0.0.0', '::', '*'])

export function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
}

export function getPrimaryReservedPorts(mihomoConfig: Partial<MihomoConfig>): Set<number> {
  const ports = new Set<number>()
  const keys = ['mixed-port', 'port', 'socks-port', 'redir-port', 'tproxy-port'] as const
  for (const key of keys) {
    const val = mihomoConfig[key]
    if (isValidPort(val)) {
      ports.add(val)
    }
  }
  return ports
}

export function normalizePortInstances(instances: PortInstanceConfig[]): PortInstanceConfig[] {
  return instances.map((item) => ({
    id: String(item.id || '').trim(),
    name: String(item.name || '').trim(),
    enabled: Boolean(item.enabled),
    port: Number(item.port),
    listen: item.listen?.trim() || '127.0.0.1',
    profileId: String(item.profileId || '').trim(),
    overrideIds: Array.isArray(item.overrideIds)
      ? Array.from(new Set(item.overrideIds.map((id) => String(id).trim()).filter(Boolean)))
      : [],
    useProfileOverrides: item.useProfileOverrides !== false,
    defaultGroup: item.defaultGroup?.trim() || undefined,
    defaultProxy: item.defaultProxy?.trim() || undefined
  }))
}

export function validatePortInstances(
  instances: PortInstanceConfig[],
  primaryConfig: Partial<MihomoConfig>
): PortInstanceConfig[] {
  const normalized = normalizePortInstances(instances)
  const primaryPorts = getPrimaryReservedPorts(primaryConfig)
  const seenIds = new Set<string>()
  const seenPorts = new Map<number, string>()

  for (const inst of normalized) {
    if (!inst.id) {
      throw new Error('实例 ID 不能为空')
    }
    if (seenIds.has(inst.id)) {
      throw new Error(`存在重复的实例 ID：${inst.id}`)
    }
    seenIds.add(inst.id)

    if (!inst.name) {
      throw new Error('实例名称不能为空')
    }
    if (!inst.profileId) {
      throw new Error(`实例「${inst.name}」必须绑定一个订阅`)
    }
    if (!isValidPort(inst.port)) {
      throw new Error(`实例「${inst.name}」端口无效：${inst.port}（需为 1–65535 的整数）`)
    }
    if (inst.listen && !VALID_LISTEN_HOSTS.has(inst.listen)) {
      throw new Error(`实例「${inst.name}」监听地址无效：${inst.listen}`)
    }
    if (primaryPorts.has(inst.port)) {
      throw new Error(`实例「${inst.name}」端口 ${inst.port} 与主内核端口冲突`)
    }
    const existingName = seenPorts.get(inst.port)
    if (existingName) {
      throw new Error(`实例「${inst.name}」端口 ${inst.port} 与实例「${existingName}」冲突`)
    }
    seenPorts.set(inst.port, inst.name)
  }

  return normalized
}

export function normalizeProcessDivertConfig(config: ProcessDivertConfig): ProcessDivertConfig {
  const dnsUpstreams = Array.isArray(config.dnsUpstreams)
    ? config.dnsUpstreams.map((s) => String(s || '').trim()).filter(Boolean)
    : undefined
  return {
    enabled: Boolean(config.enabled),
    bypassPrivateNetwork: config.bypassPrivateNetwork !== false,
    dnsProxyEnabled: config.dnsProxyEnabled === true,
    ...(dnsUpstreams && dnsUpstreams.length > 0 ? { dnsUpstreams } : {}),
    rules: Array.isArray(config.rules)
      ? config.rules.map((rule) => ({
          id: String(rule.id || '').trim(),
          enabled: Boolean(rule.enabled),
          name: rule.name?.trim() || undefined,
          matchType: rule.matchType === 'path' ? 'path' : 'name',
          pattern: String(rule.pattern || '').trim(),
          includeChildren: Boolean(rule.includeChildren),
          protocol:
            rule.protocol === 'tcp' || rule.protocol === 'udp' ? rule.protocol : 'all',
          action:
            rule.action === 'direct' || rule.action === 'reject' ? rule.action : 'proxy',
          targetPort:
            rule.targetPort !== undefined && rule.targetPort !== null
              ? Number(rule.targetPort)
              : undefined,
          targetHosts: rule.targetHosts?.trim() || undefined,
          targetPorts: rule.targetPorts?.trim() || undefined,
          showSpeedChart: rule.showSpeedChart === true,
          showTotalTraffic: rule.showTotalTraffic !== false,
          showConnCount: rule.showConnCount !== false,
          showActivePids: rule.showActivePids !== false,
          showRecentTargets: rule.showRecentTargets === true,
          showResourceUsage: rule.showResourceUsage !== false
        }))
      : []
  }
}

export function validateProcessDivertConfig(
  config: ProcessDivertConfig,
  primaryMixedPort?: number
): ProcessDivertConfig {
  const normalized = normalizeProcessDivertConfig(config)
  const seenIds = new Set<string>()

  for (const rule of normalized.rules) {
    if (!rule.id) {
      throw new Error('分流规则 ID 不能为空')
    }
    if (seenIds.has(rule.id)) {
      throw new Error(`存在重复的规则 ID：${rule.id}`)
    }
    seenIds.add(rule.id)

    if (rule.enabled && !rule.pattern) {
      throw new Error(`规则「${rule.name || rule.id}」进程匹配表达式不能为空`)
    }
    if (rule.action === 'proxy') {
      const effectivePort = rule.targetPort ?? primaryMixedPort
      if (!isValidPort(effectivePort)) {
        throw new Error(`规则「${rule.name || rule.pattern}」的目标代理端口无效`)
      }
      rule.targetPort = effectivePort
    }
  }

  return normalized
}

export async function getPortInstances(): Promise<PortInstanceConfig[]> {
  const { portInstances = [] } = await getAppConfig()
  return portInstances
}

export async function savePortInstances(
  instances: PortInstanceConfig[]
): Promise<PortInstanceConfig[]> {
  const primaryConfig = await getControledMihomoConfig()
  const validated = validatePortInstances(instances, primaryConfig)
  await patchAppConfig({ portInstances: validated })
  return validated
}

export async function getProcessDivertConfig(): Promise<ProcessDivertConfig> {
  const { processDivert } = await getAppConfig()
  return (
    processDivert ?? {
      enabled: false,
      bypassPrivateNetwork: true,
      rules: []
    }
  )
}

export async function saveProcessDivertConfig(
  config: ProcessDivertConfig
): Promise<ProcessDivertConfig> {
  const { 'mixed-port': mixedPort = 7890 } = await getControledMihomoConfig()
  const validated = validateProcessDivertConfig(config, mixedPort)
  await patchAppConfig({ processDivert: validated })
  return validated
}
