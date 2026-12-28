import {
  Button,
  Card,
  Chip,
  Input,
  Label,
  ListBox,
  Modal,
  Popover,
  Select,
  Switch
} from '@heroui/react'
import React, { useEffect, useState } from 'react'
import { FaPlus } from 'react-icons/fa6'
import {
  LuArrowDown,
  LuArrowUp,
  LuAsterisk,
  LuFolderOpen,
  LuGitFork,
  LuPencil,
  LuShieldAlert,
  LuSlidersHorizontal,
  LuTrash2
} from 'react-icons/lu'
import useSWR from 'swr'
import BasePage from '@renderer/components/base/base-page'
import ConfirmModal from '@renderer/components/base/base-confirm'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import TrafficChart from '@renderer/components/sider/traffic-chart'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import { calcTraffic } from '@renderer/utils/calc'
import {
  getFilePath,
  getProcessDivertStatus,
  previewWildcardExe,
  saveProcessDivertConfig,
  scanExeInFolder,
  setProcessDivertEnabled
} from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'

const SPEED_HISTORY_LEN = 20
const EMPTY_SPEED_HISTORY: Array<{ traffic: number; index: number }> = Array.from(
  { length: SPEED_HISTORY_LEN },
  (_, i) => ({ traffic: 0, index: i })
)

function splitPatternList(pattern: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let inQuote = false
  for (const ch of pattern) {
    if (ch === '"') {
      inQuote = !inQuote
    } else if ((ch === ';' || ch === '\n' || ch === '\r') && !inQuote) {
      const cleaned = cur.trim().replace(/^["']|["']$/g, '')
      if (cleaned) tokens.push(cleaned)
      cur = ''
    } else {
      cur += ch
    }
  }
  const tail = cur.trim().replace(/^["']|["']$/g, '')
  if (tail) tokens.push(tail)
  return tokens
}

function mergeUniquePatterns(existing: string[], incoming: string[]): { merged: string[]; added: number } {
  const seen = new Set(existing.map((item) => item.toLowerCase()))
  const merged = [...existing]
  let added = 0
  for (const raw of incoming) {
    const item = raw.trim().replace(/^["']|["']$/g, '')
    if (!item) continue
    const key = item.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(item)
      added++
    }
  }
  return { merged, added }
}

function joinPatternList(items: string[]): string {
  return items.join('; ')
}

function MiddleEllipsisPath({ value }: { value: string }): React.JSX.Element {
  const sepIndex = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'))
  if (sepIndex < 0 || sepIndex === value.length - 1) {
    return (
      <span title={value} className="min-w-0 flex-1 truncate font-mono">
        {value}
      </span>
    )
  }
  const dir = value.slice(0, sepIndex + 1)
  const file = value.slice(sepIndex + 1)
  return (
    <span title={value} className="min-w-0 flex-1 flex items-center font-mono">
      <span className="min-w-0 truncate text-default-500">{dir}</span>
      <span className="shrink-0 font-medium text-foreground">{file}</span>
    </span>
  )
}

function createEmptyRule(defaultPort: number): ProcessDivertRule {
  return {
    id: `rule_${Date.now().toString(36)}`,
    enabled: true,
    name: '',
    matchType: 'name',
    pattern: '',
    includeChildren: true,
    protocol: 'all',
    action: 'proxy',
    targetPort: defaultPort,
    targetHosts: '',
    targetPorts: ''
  }
}

const actionLabelMap: Record<ProcessDivertAction, string> = {
  proxy: '走代理端口',
  direct: '直连 (DIRECT)',
  reject: '阻断 (REJECT)'
}

interface DivertErrorHint {
  title: string
  summary: string
  checklist: string[]
}

function getDivertErrorHint(error?: string | null): DivertErrorHint | null {
  if (!error) return null
  const lower = error.toLowerCase()
  const isDriverBlocked =
    lower.includes('insufficient system resources') ||
    lower.includes('系统资源不足') ||
    lower.includes('0x5aa') ||
    lower.includes('1450') ||
    lower.includes('blocked from loading') ||
    lower.includes('1275') ||
    lower.includes('invalid image hash') ||
    lower.includes('digital signature') ||
    lower.includes('无法验证此文件的数字签名') ||
    lower.includes('marked for deletion') ||
    lower.includes('1072')

  if (!isDriverBlocked) return null

  return {
    title: 'WinDivert 驱动加载失败（可能被系统或安全软件拦截）',
    summary:
      '系统拒绝加载或启动 WinDivert64.sys 内核驱动，通常并非内存不足，而是被安全软件、反作弊或系统驱动策略拦截。',
    checklist: [
      '检查杀毒/安全软件（火绒、360、Windows Defender、卡巴斯基等）的拦截日志，将 PrismClash 安装目录及 WinDivert64.sys 加入信任区/白名单。',
      '检查是否运行了内核级游戏反作弊（如 Riot Vanguard、腾讯 ACE、BattlEye、EasyAntiCheat）或其他使用 WinDivert 的工具，关闭后重试。',
      '检查「Windows 安全中心 → 设备安全性 → 内核隔离（内存完整性）」是否拦截了驱动加载。',
      '如刚出现异常退出导致旧驱动服务挂起，完全退出 PrismClash 并重启电脑后再开启。'
    ]
  }
}

const ProcessDivert: React.FC = () => {
  const { appConfig, mutateAppConfig } = useAppConfig()
  const { controledMihomoConfig } = useControledMihomoConfig()
  const { profileConfig } = useProfileConfig()
  const primaryMixedPort = controledMihomoConfig?.['mixed-port'] || 7890
  const tunEnabled = Boolean(controledMihomoConfig?.tun?.enable)
  const instances = appConfig?.portInstances ?? []
  const profiles = profileConfig?.items ?? []

  const divertConfig: ProcessDivertConfig = appConfig?.processDivert ?? {
    enabled: false,
    bypassPrivateNetwork: true,
    rules: []
  }

  const { data: status, mutate: mutateStatus } = useSWR(
    'process-divert-status',
    getProcessDivertStatus,
    { refreshInterval: 1000, shouldRetryOnError: false }
  )

  const [editingRule, setEditingRule] = useState<ProcessDivertRule | null>(null)
  const [patternInput, setPatternInput] = useState('')
  const [scanning, setScanning] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<ProcessDivertRule | null>(null)
  const [driverErrorModal, setDriverErrorModal] = useState<{
    hint: DivertErrorHint
    rawError: string
  } | null>(null)
  const [speedHistoryMap, setSpeedHistoryMap] = useState<
    Record<string, Array<{ traffic: number; index: number }>>
  >({})
  const [wildcardOpen, setWildcardOpen] = useState(false)
  const [wildcardInput, setWildcardInput] = useState('')
  const [wildcardScanning, setWildcardScanning] = useState(false)
  const [wildcardResult, setWildcardResult] = useState<{
    normalizedPattern: string
    baseDir: string
    matches: string[]
    truncated: boolean
    error?: string
  } | null>(null)

  const handlePreviewWildcard = async (pattern: string): Promise<void> => {
    const trimmed = pattern.trim()
    if (!trimmed) {
      setWildcardResult(null)
      return
    }
    setWildcardScanning(true)
    try {
      const res = await previewWildcardExe(trimmed)
      setWildcardResult(res)
    } catch (e) {
      setWildcardResult({
        normalizedPattern: trimmed,
        baseDir: '',
        matches: [],
        truncated: false,
        error: e instanceof Error ? e.message : String(e)
      })
    } finally {
      setWildcardScanning(false)
    }
  }

  useEffect(() => {
    if (!wildcardOpen) return
    const trimmed = wildcardInput.trim()
    if (!trimmed) {
      setWildcardResult(null)
      return
    }
    const timer = window.setTimeout(() => {
      void handlePreviewWildcard(trimmed)
    }, 350)
    return (): void => {
      window.clearTimeout(timer)
    }
  }, [wildcardOpen, wildcardInput])

  const handleConfirmWildcard = (): void => {
    if (!editingRule) return
    const pat = wildcardInput.trim().replace(/^["']|["']$/g, '')
    if (!pat) return
    const { merged } = mergeUniquePatterns(splitPatternList(editingRule.pattern), [pat])
    setEditingRule({
      ...editingRule,
      matchType: 'path',
      pattern: joinPatternList(merged)
    })
    setWildcardOpen(false)
    setWildcardInput('')
    setWildcardResult(null)
    notify(`已加入通配符规则：${pat}`, { variant: 'success' })
  }

  useEffect(() => {
    const handler = (): void => {
      void mutateStatus()
      void mutateAppConfig()
    }
    const off = window.electron.ipcRenderer.on('processDivertStatusUpdated', handler)
    return (): void => {
      off()
    }
  }, [mutateStatus, mutateAppConfig])

  useEffect(() => {
    if (!status?.running) return
    const ruleStats = status.ruleStats
    if (!ruleStats) return
    const chartRuleIds = new Set(
      divertConfig.rules.filter((r) => r.enabled && r.showSpeedChart).map((r) => r.id)
    )
    if (chartRuleIds.size === 0) return
    const now = Date.now()
    setSpeedHistoryMap((prev) => {
      const next: Record<string, Array<{ traffic: number; index: number }>> = { ...prev }
      for (const ruleId of chartRuleIds) {
        const stat = ruleStats[ruleId]
        if (!stat) continue
        const sample = (stat.uploadSpeed ?? 0) + (stat.downloadSpeed ?? 0)
        const base = prev[ruleId] ?? EMPTY_SPEED_HISTORY
        next[ruleId] = [...base.slice(1), { traffic: sample, index: now }]
      }
      return next
    })
  }, [status, divertConfig.rules])

  const portOptions = [
    {
      port: primaryMixedPort,
      label: `主端口 (${primaryMixedPort})`
    },
    ...instances.map((inst) => {
      const profileName = profiles.find((p) => p.id === inst.profileId)?.name || '未绑定'
      return {
        port: inst.port,
        label: `${inst.port} · ${inst.name} (${profileName})`
      }
    })
  ]

  const formatTargetPort = (port: number | undefined): string => {
    if (!port) return `主端口 (${primaryMixedPort})`
    const found = portOptions.find((o) => o.port === port)
    return found ? found.label : `端口 ${port}`
  }

  const persistConfig = async (next: ProcessDivertConfig): Promise<void> => {
    setSaving(true)
    try {
      await saveProcessDivertConfig(next)
      await mutateAppConfig()
      await mutateStatus()
    } finally {
      setSaving(false)
    }
  }

  const handleToggleMaster = async (enabled: boolean): Promise<void> => {
    setSaving(true)
    try {
      const nextStatus = await setProcessDivertEnabled(enabled)
      await mutateStatus(nextStatus, false)
      await mutateAppConfig()
      if (enabled && nextStatus?.error) {
        const hint = getDivertErrorHint(nextStatus.error)
        if (hint) {
          setDriverErrorModal({ hint, rawError: nextStatus.error })
        }
      }
    } catch (e) {
      const rawError = e instanceof Error ? e.message : String(e)
      const hint = enabled ? getDivertErrorHint(rawError) : null
      if (hint) {
        setDriverErrorModal({ hint, rawError })
      } else {
        notify(e, { variant: 'danger' })
      }
      await mutateStatus().catch(() => {})
      mutateAppConfig()
    } finally {
      setSaving(false)
    }
  }

  const handleToggleBypassPrivate = async (bypassPrivateNetwork: boolean): Promise<void> => {
    try {
      await persistConfig({ ...divertConfig, bypassPrivateNetwork })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleToggleDnsProxy = async (dnsProxyEnabled: boolean): Promise<void> => {
    try {
      await persistConfig({ ...divertConfig, dnsProxyEnabled })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleSaveRule = async (): Promise<void> => {
    if (!editingRule) return
    try {
      const currentList = splitPatternList(editingRule.pattern)
      const pending = splitPatternList(patternInput)
      const { merged } = mergeUniquePatterns(currentList, pending)
      const ruleToSave: ProcessDivertRule = {
        ...editingRule,
        pattern: joinPatternList(merged)
      }
      const nextRules = isCreating
        ? [...divertConfig.rules, ruleToSave]
        : divertConfig.rules.map((r) => (r.id === ruleToSave.id ? ruleToSave : r))
      await persistConfig({ ...divertConfig, rules: nextRules })
      setEditingRule(null)
      setPatternInput('')
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleToggleRuleDisplay = async (
    id: string,
    patch: Partial<
      Pick<
        ProcessDivertRule,
        | 'showSpeedChart'
        | 'showTotalTraffic'
        | 'showConnCount'
        | 'showActivePids'
        | 'showRecentTargets'
        | 'showResourceUsage'
      >
    >
  ): Promise<void> => {
    const nextRules = divertConfig.rules.map((r) => (r.id === id ? { ...r, ...patch } : r))
    try {
      await persistConfig({ ...divertConfig, rules: nextRules })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleToggleRule = async (id: string, enabled: boolean): Promise<void> => {
    try {
      const nextRules = divertConfig.rules.map((r) => (r.id === id ? { ...r, enabled } : r))
      await persistConfig({ ...divertConfig, rules: nextRules })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleMoveRule = async (index: number, delta: -1 | 1): Promise<void> => {
    const target = index + delta
    if (target < 0 || target >= divertConfig.rules.length) return
    const nextRules = [...divertConfig.rules]
    const [moved] = nextRules.splice(index, 1)
    nextRules.splice(target, 0, moved)
    try {
      await persistConfig({ ...divertConfig, rules: nextRules })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleDeleteRule = async (id: string): Promise<void> => {
    try {
      await persistConfig({
        ...divertConfig,
        rules: divertConfig.rules.filter((r) => r.id !== id)
      })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleAddPatternInput = (): void => {
    if (!editingRule) return
    const incoming = splitPatternList(patternInput)
    if (incoming.length === 0) return
    const { merged } = mergeUniquePatterns(splitPatternList(editingRule.pattern), incoming)
    const hasPath = incoming.some((item) => item.includes('\\') || item.includes('/'))
    setEditingRule({
      ...editingRule,
      matchType: hasPath ? 'path' : editingRule.matchType,
      pattern: joinPatternList(merged)
    })
    setPatternInput('')
  }

  const handleRemovePattern = (target: string): void => {
    if (!editingRule) return
    const next = splitPatternList(editingRule.pattern).filter((item) => item !== target)
    setEditingRule({
      ...editingRule,
      pattern: joinPatternList(next)
    })
  }

  const handlePickExe = async (): Promise<void> => {
    if (!editingRule) return
    const targetId = editingRule.id
    try {
      const picked = await getFilePath(['exe'], '选择需要分流的程序')
      if (picked && picked[0]) {
        const exePath = picked[0]
        setEditingRule((prev) => {
          if (!prev || prev.id !== targetId) return prev
          const { merged } = mergeUniquePatterns(splitPatternList(prev.pattern), [exePath])
          return {
            ...prev,
            matchType: 'path',
            pattern: joinPatternList(merged),
            name: prev.name || exePath.split(/[\\/]/).pop() || ''
          }
        })
      }
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleScanFolder = async (): Promise<void> => {
    if (!editingRule) return
    const targetId = editingRule.id
    setScanning(true)
    try {
      const result = await scanExeInFolder()
      if (!result) return
      if (result.files.length === 0) {
        notify('所选文件夹内未扫描到 .exe 文件', { variant: 'warning' })
        return
      }
      const folderName = result.folder.split(/[\\/]/).filter(Boolean).pop() || ''
      let addedCount = 0
      setEditingRule((prev) => {
        if (!prev || prev.id !== targetId) return prev
        const { merged, added } = mergeUniquePatterns(splitPatternList(prev.pattern), result.files)
        addedCount = added
        return {
          ...prev,
          matchType: 'path',
          pattern: joinPatternList(merged),
          name: prev.name || folderName
        }
      })
      notify(`扫描完成：发现 ${result.files.length} 个 exe，新增 ${addedCount} 项`, {
        variant: 'success'
      })
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setScanning(false)
    }
  }

  const editingPatternList = editingRule ? splitPatternList(editingRule.pattern) : []

  return (
    <BasePage
      title="进程分流"
      header={
        <Button
          size="sm"
          variant="primary"
          className="app-nodrag"
          onPress={() => {
            setIsCreating(true)
            setPatternInput('')
            setEditingRule(createEmptyRule(instances[0]?.port || primaryMixedPort))
          }}
        >
          <FaPlus className="text-xs" />
          新增规则
        </Button>
      }
    >
      <div className="p-4 space-y-4">
        {tunEnabled && (
          <Card className="border border-warning bg-warning/10">
            <Card.Content className="py-2.5 px-3 text-sm text-warning">
              当前已开启虚拟网卡 (Tun) 模式，为防止流量双重接管产生环路，WinDivert 进程分流已被互斥锁定。如需使用请先关闭虚拟网卡。
            </Card.Content>
          </Card>
        )}

        {status && !status.isAdmin && !status.running && (
          <Card className="border border-primary/40 bg-primary/10">
            <Card.Content className="py-2.5 px-3 text-sm text-primary">
              当前主程序为普通权限模式，开启进程分流时将通过 UAC 按需提权启动独立的 WinDivert 引擎。
            </Card.Content>
          </Card>
        )}

        <SettingCard className="px-0! my-0!" header="WinDivert 透明进程分流（支持 IPv4 / IPv6）">
          <SettingItem
            compatKey="legacy"
            title="启用 WinDivert 进程分流"
            actions={
              <Chip
                size="sm"
                className="ml-2.5"
                color={status?.running ? 'success' : 'default'}
                variant="soft"
              >
                <Chip.Label>{status?.running ? '运行中' : '未运行'}</Chip.Label>
              </Chip>
            }
            divider
          >
            <Switch
              size="sm"
              aria-label="启用 WinDivert 进程分流"
              isSelected={Boolean(status?.running || divertConfig.enabled)}
              isDisabled={saving || tunEnabled || (status ? !status.available : false)}
              onChange={(v) => void handleToggleMaster(v)}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch.Content>
            </Switch>
          </SettingItem>
          <SettingItem compatKey="legacy" title="跳过局域网与私网地址" divider>
            <Switch
              size="sm"
              aria-label="跳过局域网与私网地址"
              isSelected={divertConfig.bypassPrivateNetwork}
              isDisabled={saving}
              onChange={(v) => void handleToggleBypassPrivate(v)}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch.Content>
            </Switch>
          </SettingItem>
          <SettingItem
            compatKey="legacy"
            title="透明 DNS 防泄露（命中规则进程的 53 端口经代理 TCP 解析）"
            divider
          >
            <Switch
              size="sm"
              aria-label="透明 DNS 防泄露"
              isSelected={Boolean(divertConfig.dnsProxyEnabled)}
              isDisabled={saving}
              onChange={(v) => void handleToggleDnsProxy(v)}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch.Content>
            </Switch>
          </SettingItem>
          <div className="select-text min-h-8 w-full flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 pt-1">
            <h4 className="text-md leading-8 whitespace-nowrap">引擎状态</h4>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-default-500">
              <span>驱动：{status?.driverLoaded ? '已加载' : '未加载'}</span>
              {status?.sidecarPid ? <span>PID：{status.sidecarPid}</span> : null}
              {status?.tcpRelayPort ? (
                <span>
                  Relay：{status.tcpRelayPort}
                  {status.tcpRelayPort6 ? ` / v6:${status.tcpRelayPort6}` : ''}
                </span>
              ) : null}
              <span>命中包数：{status?.matchedPackets ?? 0}</span>
              <span>UDP 会话：{status?.activeUdpSessions ?? 0}</span>
              {typeof status?.cpuPercent === 'number' && (
                <span>引擎 CPU：{status.cpuPercent.toFixed(1)}%</span>
              )}
              {typeof status?.memoryBytes === 'number' && (
                <span>引擎内存：{calcTraffic(status.memoryBytes)}</span>
              )}
            </div>
          </div>
        </SettingCard>

        {status?.error &&
          (() => {
            const hint = getDivertErrorHint(status.error)
            if (!hint) {
              return (
                <div className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger break-all">
                  {status.error}
                </div>
              )
            }
            return (
              <Card className="border border-danger/50 bg-danger/10">
                <Card.Content className="py-2.5 px-3 flex items-start justify-between gap-3">
                  <div className="min-w-0 flex items-start gap-2.5">
                    <LuShieldAlert className="mt-0.5 shrink-0 text-lg text-danger" />
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm font-semibold text-danger">{hint.title}</div>
                      <div className="text-xs text-danger/90">{hint.summary}</div>
                      <div className="text-xs font-mono text-danger/80 break-all">
                        {status.error}
                      </div>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="danger-soft"
                    className="shrink-0"
                    onPress={() => setDriverErrorModal({ hint, rawError: status.error! })}
                  >
                    排查建议
                  </Button>
                </Card.Content>
              </Card>
            )
          })()}

        <div className="space-y-3 pt-1">
          <div className="flex items-center justify-between px-0.5 pb-0.5">
            <span className="text-base font-semibold">进程分流规则（按顺序优先匹配）</span>
            <span className="text-sm text-default-500">共 {divertConfig.rules.length} 条</span>
          </div>

          {divertConfig.rules.length === 0 ? (
            <Card className="border border-dashed border-divider">
              <Card.Content className="py-10 flex flex-col items-center gap-2 text-center">
                <LuGitFork className="text-3xl text-default-400" />
                <div className="text-base font-medium">暂无进程分流规则</div>
                <div className="text-sm text-default-500">
                  无需开启系统代理或 Tun，直接按进程将指定软件流量导向 20001 / 20002 等多开端口
                </div>
              </Card.Content>
            </Card>
          ) : (
            divertConfig.rules.map((rule, index) => {
              const isProxy = rule.action === 'proxy'
              const isRunning = Boolean(status?.running)
              const showMetricsBar = isProxy && rule.enabled && isRunning
              const stat = status?.ruleStats?.[rule.id]
              const up = stat?.uploadSpeed ?? 0
              const down = stat?.downloadSpeed ?? 0
              const totalUp = stat?.uploadBytes ?? 0
              const totalDown = stat?.downloadBytes ?? 0
              const tcpCount = stat?.activeTcpConns ?? 0
              const udpCount = stat?.activeUdpSessions ?? 0
              const activePids = stat?.activePids ?? 0
              const matchedPidCount = stat?.matchedPidCount
              const ruleCpuPct = stat?.cpuPercent
              const ruleMemBytes = stat?.memoryBytes
              const recentTargets = stat?.recentTargets ?? []
              const showSpeedChart = rule.showSpeedChart === true
              const showTotalTraffic = rule.showTotalTraffic !== false
              const showConnCount = rule.showConnCount !== false
              const showActivePids = rule.showActivePids !== false
              const showRecentTargets = rule.showRecentTargets === true
              const showResourceUsage = rule.showResourceUsage !== false
              const speedActive = up > 0 || down > 0
              const totalActive = totalUp > 0 || totalDown > 0
              const connActive = tcpCount > 0 || udpCount > 0
              const pidActive = activePids > 0 || (matchedPidCount ?? 0) > 0
              const chartData = speedHistoryMap[rule.id] ?? EMPTY_SPEED_HISTORY
              const patternList = splitPatternList(rule.pattern)
              const previewPatterns = patternList.slice(0, 3)

              const accentBarClass = !rule.enabled
                ? 'bg-default-300'
                : rule.action === 'reject'
                  ? 'bg-danger'
                  : rule.action === 'direct'
                    ? 'bg-success'
                    : 'bg-accent'

              const metaItems: Array<{ label: string; title?: string }> = [
                { label: rule.matchType === 'path' ? '路径' : '进程名' }
              ]
              if (rule.includeChildren) {
                metaItems.push({ label: '含子进程' })
              }
              metaItems.push({ label: (rule.protocol || 'all').toUpperCase() })
              if (rule.targetHosts?.trim()) {
                metaItems.push({ label: '目标 IP 过滤', title: rule.targetHosts.trim() })
              }
              if (rule.targetPorts?.trim()) {
                metaItems.push({ label: '目标端口过滤', title: rule.targetPorts.trim() })
              }

              const displayToggles: Array<{
                key:
                  | 'showSpeedChart'
                  | 'showTotalTraffic'
                  | 'showConnCount'
                  | 'showActivePids'
                  | 'showRecentTargets'
                  | 'showResourceUsage'
                label: string
                checked: boolean
              }> = [
                { key: 'showSpeedChart', label: '背景速度图', checked: showSpeedChart },
                { key: 'showTotalTraffic', label: '累计总流量', checked: showTotalTraffic },
                { key: 'showConnCount', label: 'TCP / UDP 连接数', checked: showConnCount },
                { key: 'showActivePids', label: '命中进程数', checked: showActivePids },
                { key: 'showRecentTargets', label: '最近连接目标', checked: showRecentTargets },
                { key: 'showResourceUsage', label: 'CPU / 内存占用', checked: showResourceUsage }
              ]

              return (
                <Card
                  key={rule.id}
                  className={`relative overflow-hidden border border-divider transition-opacity ${
                    rule.enabled ? '' : 'opacity-60'
                  }`}
                >
                  <div
                    className={`pointer-events-none absolute left-2 top-3 bottom-3 w-[3px] rounded-full ${accentBarClass}`}
                  />
                  {showMetricsBar && showSpeedChart && (
                    <div className="pointer-events-none absolute inset-0 opacity-20">
                      <TrafficChart data={chartData} isActive={false} color="#3b82f6" />
                    </div>
                  )}
                  <Card.Content className="relative z-10 py-3 pl-5 pr-3 space-y-2.5">
                    {/* 顶栏：优先级序号 + 标题 + 动作标签 + 元信息 + 操作按钮 + 启用开关 */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 flex items-center gap-2 flex-wrap">
                        <span className="inline-flex h-5 min-w-6 shrink-0 items-center justify-center rounded bg-default-100 px-1.5 font-mono text-xs font-semibold text-default-500 tabular-nums">
                          #{index + 1}
                        </span>
                        <span className="font-semibold text-base truncate text-foreground">
                          {rule.name || rule.pattern}
                        </span>
                        <Chip
                          size="sm"
                          color={
                            rule.action === 'reject'
                              ? 'danger'
                              : rule.action === 'direct'
                                ? 'success'
                                : 'accent'
                          }
                          variant="soft"
                        >
                          <Chip.Label>
                            {rule.action === 'proxy'
                              ? formatTargetPort(rule.targetPort)
                              : actionLabelMap[rule.action]}
                          </Chip.Label>
                        </Chip>
                        <span className="inline-flex items-center flex-wrap gap-x-1.5 text-xs text-default-400">
                          {metaItems.map((item, idx) => (
                            <React.Fragment key={item.label}>
                              {idx > 0 && <span aria-hidden="true">·</span>}
                              <span title={item.title}>{item.label}</span>
                            </React.Fragment>
                          ))}
                        </span>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {isProxy && (
                          <Popover>
                            <Button
                              size="sm"
                              variant="ghost"
                              isIconOnly
                              aria-label="卡片监控显示设置"
                              isDisabled={saving}
                            >
                              <LuSlidersHorizontal />
                            </Button>
                            <Popover.Content placement="bottom end" className="w-56">
                              <Popover.Dialog className="p-3 space-y-2.5">
                                <Popover.Heading className="text-xs font-semibold text-default-500">
                                  卡片监控显示项
                                </Popover.Heading>
                                <div className="space-y-2">
                                  {displayToggles.map((item) => (
                                    <label
                                      key={item.key}
                                      className="flex items-center justify-between gap-3 text-sm text-foreground cursor-pointer select-none"
                                    >
                                      <span>{item.label}</span>
                                      <Switch
                                        size="sm"
                                        aria-label={`显示${item.label}`}
                                        isSelected={item.checked}
                                        isDisabled={saving}
                                        onChange={(v) =>
                                          void handleToggleRuleDisplay(rule.id, {
                                            [item.key]: v
                                          })
                                        }
                                      >
                                        <Switch.Content>
                                          <Switch.Control>
                                            <Switch.Thumb />
                                          </Switch.Control>
                                        </Switch.Content>
                                      </Switch>
                                    </label>
                                  ))}
                                </div>
                              </Popover.Dialog>
                            </Popover.Content>
                          </Popover>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          isIconOnly
                          aria-label="上移"
                          isDisabled={index === 0 || saving}
                          onPress={() => void handleMoveRule(index, -1)}
                        >
                          <LuArrowUp />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          isIconOnly
                          aria-label="下移"
                          isDisabled={index === divertConfig.rules.length - 1 || saving}
                          onPress={() => void handleMoveRule(index, 1)}
                        >
                          <LuArrowDown />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          isIconOnly
                          aria-label="编辑规则"
                          onPress={() => {
                            setIsCreating(false)
                            setPatternInput('')
                            setEditingRule({ ...rule })
                          }}
                        >
                          <LuPencil />
                        </Button>
                        <Button
                          size="sm"
                          variant="danger-soft"
                          isIconOnly
                          aria-label="删除规则"
                          isDisabled={saving}
                          onPress={() => setDeleteTarget(rule)}
                        >
                          <LuTrash2 />
                        </Button>
                        <div className="mx-1 h-4 w-px bg-divider" />
                        <Switch
                          size="sm"
                          aria-label={`启用规则 ${rule.name || rule.pattern}`}
                          isSelected={rule.enabled}
                          isDisabled={saving}
                          onChange={(v) => void handleToggleRule(rule.id, v)}
                        >
                          <Switch.Content>
                            <Switch.Control>
                              <Switch.Thumb />
                            </Switch.Control>
                          </Switch.Content>
                        </Switch>
                      </div>
                    </div>

                    {/* 中栏：匹配进程预览（文件名优先截断） */}
                    {patternList.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        {previewPatterns.map((item) => (
                          <div
                            key={item}
                            className="inline-flex max-w-[300px] items-center rounded-md border border-divider/60 bg-default-100/70 px-2 py-0.5 text-xs"
                          >
                            <MiddleEllipsisPath value={item} />
                          </div>
                        ))}
                        {patternList.length > 3 && (
                          <span
                            title={patternList.slice(3).join('\n')}
                            className="inline-flex items-center rounded-md bg-default-100/60 px-1.5 py-0.5 text-xs text-default-500"
                          >
                            +{patternList.length - 3} 项
                          </span>
                        )}
                      </div>
                    )}

                    {/* 底栏：独立浅底实时监控指标条（仅运行中且启用的代理规则显示） */}
                    {showMetricsBar && (
                      <div className="rounded-lg border border-divider/60 bg-default-50/80 px-3 py-2 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs tabular-nums">
                          <div className="inline-flex items-center gap-1.5">
                            <span className="text-default-400">速率</span>
                            <span
                              className={
                                speedActive ? 'font-medium text-foreground' : 'text-default-400'
                              }
                            >
                              ↑ {calcTraffic(up)}/s · ↓ {calcTraffic(down)}/s
                            </span>
                          </div>
                          {showTotalTraffic && (
                            <div className="inline-flex items-center gap-1.5">
                              <span className="text-default-400">总流量</span>
                              <span className={totalActive ? 'text-foreground' : 'text-default-400'}>
                                ↑ {calcTraffic(totalUp)} · ↓ {calcTraffic(totalDown)}
                              </span>
                            </div>
                          )}
                          {showConnCount && (
                            <div className="inline-flex items-center gap-1.5">
                              <span className="text-default-400">连接</span>
                              <span className={connActive ? 'text-foreground' : 'text-default-400'}>
                                TCP {tcpCount} · UDP {udpCount}
                              </span>
                            </div>
                          )}
                          {showActivePids && (
                            <div className="inline-flex items-center gap-1.5">
                              <span className="text-default-400">进程</span>
                              <span className={pidActive ? 'text-foreground' : 'text-default-400'}>
                                {typeof matchedPidCount === 'number'
                                  ? `${activePids}/${matchedPidCount}`
                                  : activePids}
                              </span>
                            </div>
                          )}
                          {showResourceUsage &&
                            (typeof ruleCpuPct === 'number' ||
                              typeof ruleMemBytes === 'number') && (
                              <div className="inline-flex items-center gap-1.5">
                                <span className="text-default-400">占用</span>
                                <span className="text-foreground">
                                  {typeof ruleCpuPct === 'number'
                                    ? `CPU ${ruleCpuPct.toFixed(1)}%`
                                    : ''}
                                  {typeof ruleCpuPct === 'number' &&
                                  typeof ruleMemBytes === 'number'
                                    ? ' · '
                                    : ''}
                                  {typeof ruleMemBytes === 'number'
                                    ? `内存 ${calcTraffic(ruleMemBytes)}`
                                    : ''}
                                </span>
                              </div>
                            )}
                        </div>

                        {showRecentTargets && (
                          <div className="flex flex-wrap items-center gap-1.5 border-t border-divider/50 pt-1.5 text-xs text-default-500">
                            <span className="shrink-0 text-default-400">最近目标</span>
                            {recentTargets.length === 0 ? (
                              <span className="text-default-400">暂无</span>
                            ) : (
                              recentTargets.map((target) => (
                                <span
                                  key={target}
                                  title={target}
                                  className="max-w-[260px] truncate rounded bg-default-100 px-1.5 py-0.5 font-mono text-xs text-foreground"
                                >
                                  {target}
                                </span>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </Card.Content>
                </Card>
              )
            })
          )}
        </div>
      </div>

      {editingRule && (
        <Modal>
          <Modal.Backdrop
            isOpen={true}
            onOpenChange={(open) => {
              if (!open) {
                setEditingRule(null)
                setPatternInput('')
              }
            }}
            variant="blur"
            className="top-12 h-[calc(100%-48px)]"
          >
            <Modal.Container scroll="inside" className="h-full">
              <Modal.Dialog className="w-160 max-w-[calc(100vw-32px)]">
                <Modal.Header className="app-drag">
                  <Modal.Heading>{isCreating ? '新增分流规则' : '编辑分流规则'}</Modal.Heading>
                </Modal.Header>
                <Modal.Body className="space-y-3 py-3">
                  <div className="space-y-1">
                    <Label className="block text-sm">规则备注（可选）</Label>
                    <Input
                      className="w-full"
                      value={editingRule.name || ''}
                      onChange={(e) => setEditingRule({ ...editingRule, name: e.target.value })}
                      placeholder="例如：Chrome 走订阅 A"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="block text-sm">匹配方式</Label>
                      <Select
                        aria-label="匹配方式"
                        value={editingRule.matchType}
                        onChange={(val) =>
                          setEditingRule({
                            ...editingRule,
                            matchType: val === 'path' ? 'path' : 'name'
                          })
                        }
                      >
                        <Select.Trigger>
                          <Select.Value>
                            {editingRule.matchType === 'path' ? '完整路径' : '进程名称'}
                          </Select.Value>
                          <Select.Indicator />
                        </Select.Trigger>
                        <Select.Popover>
                          <ListBox>
                            <ListBox.Item id="name" textValue="进程名称">
                              进程名称 (如 chrome.exe)
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                            <ListBox.Item id="path" textValue="完整路径">
                              完整路径 (如 C:\...\app.exe)
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          </ListBox>
                        </Select.Popover>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label className="block text-sm">传输协议</Label>
                      <Select
                        aria-label="传输协议"
                        value={editingRule.protocol || 'all'}
                        onChange={(val) =>
                          setEditingRule({
                            ...editingRule,
                            protocol:
                              val === 'tcp' || val === 'udp' ? val : 'all'
                          })
                        }
                      >
                        <Select.Trigger>
                          <Select.Value>{(editingRule.protocol || 'all').toUpperCase()}</Select.Value>
                          <Select.Indicator />
                        </Select.Trigger>
                        <Select.Popover>
                          <ListBox>
                            <ListBox.Item id="all" textValue="ALL">
                              全部 (TCP + UDP)
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                            <ListBox.Item id="tcp" textValue="TCP">
                              仅 TCP
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                            <ListBox.Item id="udp" textValue="UDP">
                              仅 UDP
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          </ListBox>
                        </Select.Popover>
                      </Select>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <Label className="block text-sm">
                        进程列表（共 {editingPatternList.length} 项）
                      </Label>
                      {editingPatternList.length > 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-danger"
                          onPress={() => setEditingRule({ ...editingRule, pattern: '' })}
                        >
                          清空列表
                        </Button>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <Input
                        className="flex-1 min-w-0"
                        value={patternInput}
                        onChange={(e) => setPatternInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            handleAddPatternInput()
                          }
                        }}
                        placeholder="输入进程名或路径后回车添加"
                      />
                      <Button variant="secondary" onPress={handleAddPatternInput}>
                        添加
                      </Button>
                      <Button variant="secondary" onPress={() => void handlePickExe()}>
                        <LuFolderOpen />
                        选择程序
                      </Button>
                      <Button
                        variant="secondary"
                        isDisabled={scanning}
                        onPress={() => void handleScanFolder()}
                      >
                        {scanning ? '扫描中...' : '扫描文件夹'}
                      </Button>
                      <Button
                        variant="secondary"
                        onPress={() => {
                          setWildcardInput('')
                          setWildcardResult(null)
                          setWildcardOpen(true)
                        }}
                      >
                        <LuAsterisk />
                        通配符录入
                      </Button>
                    </div>
                    <div className="max-h-44 overflow-y-auto custom-scrollbar rounded-lg border border-divider bg-default-50 p-1.5 space-y-1">
                      {editingPatternList.length === 0 ? (
                        <div className="py-4 text-center text-sm text-default-400">
                          暂无进程，请手动添加、选择 .exe 或扫描文件夹
                        </div>
                      ) : (
                        editingPatternList.map((item) => (
                          <div
                            key={item}
                            className="flex items-center justify-between gap-2 rounded-md bg-background px-2.5 py-1.5 text-sm"
                          >
                            <MiddleEllipsisPath value={item} />
                            <Button
                              size="sm"
                              variant="danger-soft"
                              isIconOnly
                              aria-label={`移除 ${item}`}
                              className="h-6 min-w-6 shrink-0"
                              onPress={() => handleRemovePattern(item)}
                            >
                              <LuTrash2 />
                            </Button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="flex items-center justify-between py-1">
                    <Label className="text-sm">包含子进程（沿进程树继承）</Label>
                    <Switch
                      size="sm"
                      aria-label="包含子进程"
                      isSelected={editingRule.includeChildren}
                      onChange={(v) => setEditingRule({ ...editingRule, includeChildren: v })}
                    >
                      <Switch.Content>
                        <Switch.Control>
                          <Switch.Thumb />
                        </Switch.Control>
                      </Switch.Content>
                    </Switch>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="block text-sm">分流动作</Label>
                      <Select
                        aria-label="分流动作"
                        value={editingRule.action}
                        onChange={(val) =>
                          setEditingRule({
                            ...editingRule,
                            action:
                              val === 'direct' || val === 'reject' ? val : 'proxy'
                          })
                        }
                      >
                        <Select.Trigger>
                          <Select.Value>{actionLabelMap[editingRule.action]}</Select.Value>
                          <Select.Indicator />
                        </Select.Trigger>
                        <Select.Popover>
                          <ListBox>
                            <ListBox.Item id="proxy" textValue="走代理端口">
                              走代理端口
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                            <ListBox.Item id="direct" textValue="直连 (DIRECT)">
                              直连 (DIRECT)
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                            <ListBox.Item id="reject" textValue="阻断 (REJECT)">
                              阻断 (REJECT)
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          </ListBox>
                        </Select.Popover>
                      </Select>
                    </div>
                    {editingRule.action === 'proxy' && (
                      <div className="space-y-1">
                        <Label className="block text-sm">目标端口</Label>
                        <Select
                          aria-label="目标端口"
                          value={String(editingRule.targetPort || primaryMixedPort)}
                          onChange={(val) =>
                            setEditingRule({
                              ...editingRule,
                              targetPort: parseInt(String(val), 10) || primaryMixedPort
                            })
                          }
                        >
                          <Select.Trigger>
                            <Select.Value className="truncate whitespace-nowrap">
                              {formatTargetPort(editingRule.targetPort)}
                            </Select.Value>
                            <Select.Indicator />
                          </Select.Trigger>
                          <Select.Popover>
                            <ListBox>
                              {portOptions.map((opt) => (
                                <ListBox.Item
                                  key={String(opt.port)}
                                  id={String(opt.port)}
                                  textValue={opt.label}
                                >
                                  {opt.label}
                                  <ListBox.ItemIndicator />
                                </ListBox.Item>
                              ))}
                            </ListBox>
                          </Select.Popover>
                        </Select>
                      </div>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="block text-sm">目标 IP / CIDR（可选，留空为全部）</Label>
                      <Input
                        value={editingRule.targetHosts || ''}
                        onChange={(e) =>
                          setEditingRule({ ...editingRule, targetHosts: e.target.value })
                        }
                        placeholder="如 1.1.1.1; 2606:4700::/32"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="block text-sm">目标端口过滤（可选，留空为全部）</Label>
                      <Input
                        value={editingRule.targetPorts || ''}
                        onChange={(e) =>
                          setEditingRule({ ...editingRule, targetPorts: e.target.value })
                        }
                        placeholder="如 80; 443; 8000-9000"
                      />
                    </div>
                  </div>
                </Modal.Body>
                <Modal.Footer>
                  <Button
                    variant="secondary"
                    onPress={() => {
                      setEditingRule(null)
                      setPatternInput('')
                    }}
                  >
                    取消
                  </Button>
                  <Button variant="primary" isDisabled={saving} onPress={() => void handleSaveRule()}>
                    保存规则
                  </Button>
                </Modal.Footer>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      )}
      {deleteTarget && (
        <ConfirmModal
          title="删除分流规则"
          description={`确定要删除分流规则「${deleteTarget.name || '未命名规则'}」吗？`}
          confirmText="删除"
          onChange={(open) => {
            if (!open) setDeleteTarget(null)
          }}
          onConfirm={() => handleDeleteRule(deleteTarget.id)}
        />
      )}
      {wildcardOpen && (
        <Modal>
          <Modal.Backdrop
            isOpen={true}
            onOpenChange={(open) => {
              if (!open) {
                setWildcardOpen(false)
                setWildcardResult(null)
              }
            }}
            variant="blur"
            className="top-12 h-[calc(100%-48px)]"
          >
            <Modal.Container scroll="inside" className="h-full">
              <Modal.Dialog className="w-170 max-w-[calc(100vw-32px)]">
                <Modal.Header className="app-drag">
                  <Modal.Heading>目录通配符录入</Modal.Heading>
                </Modal.Header>
                <Modal.Body className="space-y-4">
                  <div className="space-y-2">
                    <Label className="block text-sm">路径通配符（支持 * 单层、** 跨多层目录、目录结尾 \）</Label>
                    <div className="flex gap-2">
                      <Input
                        className="flex-1 min-w-0 font-mono"
                        value={wildcardInput}
                        onChange={(e) => setWildcardInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void handlePreviewWildcard(wildcardInput)
                          }
                        }}
                        placeholder="如 C:\Program Files\WindowsApps\OpenAI.Codex_*\**"
                      />
                      <Button
                        variant="secondary"
                        isDisabled={wildcardScanning || !wildcardInput.trim()}
                        onPress={() => void handlePreviewWildcard(wildcardInput)}
                      >
                        {wildcardScanning ? '扫描中...' : '匹配预览'}
                      </Button>
                    </div>
                    <div className="text-sm text-default-500">
                      示例：<code>C:\Program Files\WindowsApps\OpenAI.Codex_*\**\Codex.exe</code> 或{' '}
                      <code>C:\Program Files\WindowsApps\OpenAI.Codex_*\</code>（加入的是通配符本身，升级换目录后仍自动生效）
                    </div>
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-sm">
                      <span className="font-medium">
                        {wildcardScanning
                          ? '正在扫描匹配的可执行文件...'
                          : wildcardResult
                            ? `匹配到 ${wildcardResult.matches.length} 个 .exe${wildcardResult.truncated ? '（已截断，仅展示部分）' : ''}`
                            : '输入通配符后将自动预览匹配的 .exe'}
                      </span>
                      {wildcardResult?.baseDir && (
                        <span className="text-default-400 truncate max-w-80" title={wildcardResult.baseDir}>
                          根目录：{wildcardResult.baseDir}
                        </span>
                      )}
                    </div>
                    {wildcardResult?.error && (
                      <div className="rounded-md bg-danger/10 px-3 py-2 text-sm text-danger">
                        {wildcardResult.error}
                      </div>
                    )}
                    <div className="max-h-60 overflow-y-auto custom-scrollbar rounded-lg border border-divider bg-default-50 p-1.5 space-y-1">
                      {!wildcardResult || wildcardResult.matches.length === 0 ? (
                        <div className="py-6 text-center text-sm text-default-400">
                          {wildcardScanning ? '扫描中...' : '暂无匹配的 .exe 文件'}
                        </div>
                      ) : (
                        wildcardResult.matches.map((item) => (
                          <div
                            key={item}
                            className="flex items-center rounded-md bg-background px-2.5 py-1.5 text-sm"
                          >
                            <MiddleEllipsisPath value={item} />
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </Modal.Body>
                <Modal.Footer>
                  <Button
                    variant="secondary"
                    onPress={() => {
                      setWildcardOpen(false)
                      setWildcardResult(null)
                    }}
                  >
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    isDisabled={!wildcardInput.trim()}
                    onPress={handleConfirmWildcard}
                  >
                    加入通配符规则
                  </Button>
                </Modal.Footer>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      )}
      {driverErrorModal && (
        <Modal>
          <Modal.Backdrop
            isOpen={true}
            onOpenChange={(open) => {
              if (!open) setDriverErrorModal(null)
            }}
            variant="blur"
            className="top-12 h-[calc(100%-48px)]"
          >
            <Modal.Container scroll="inside" className="h-full">
              <Modal.Dialog className="w-140 max-w-[calc(100vw-32px)]">
                <Modal.Header className="app-drag">
                  <Modal.Heading className="flex items-center gap-2 text-danger">
                    <LuShieldAlert className="shrink-0 text-xl" />
                    <span>{driverErrorModal.hint.title}</span>
                  </Modal.Heading>
                </Modal.Header>
                <Modal.Body className="space-y-3 py-3 text-sm">
                  <p className="text-default-600">{driverErrorModal.hint.summary}</p>
                  <div className="space-y-1.5">
                    <div className="font-medium text-foreground">建议按以下顺序排查：</div>
                    <ol className="list-decimal pl-5 space-y-1.5 text-default-600">
                      {driverErrorModal.hint.checklist.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ol>
                  </div>
                  <div className="space-y-1">
                    <div className="text-xs font-medium text-default-500">原始错误信息</div>
                    <div className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 font-mono text-xs text-danger break-all select-text">
                      {driverErrorModal.rawError}
                    </div>
                  </div>
                </Modal.Body>
                <Modal.Footer>
                  <Button variant="primary" onPress={() => setDriverErrorModal(null)}>
                    我知道了
                  </Button>
                </Modal.Footer>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      )}
    </BasePage>
  )
}

export default ProcessDivert
