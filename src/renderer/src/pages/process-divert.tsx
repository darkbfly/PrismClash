import { Button, Card, Chip, Input, Label, ListBox, Modal, Select, Switch } from '@heroui/react'
import React, { useEffect, useState } from 'react'
import { FaPlus } from 'react-icons/fa6'
import {
  LuArrowDown,
  LuArrowUp,
  LuFolderOpen,
  LuGitFork,
  LuPencil,
  LuTrash2
} from 'react-icons/lu'
import useSWR from 'swr'
import BasePage from '@renderer/components/base/base-page'
import SettingCard from '@renderer/components/base/base-setting-card'
import SettingItem from '@renderer/components/base/base-setting-item'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import { calcTraffic } from '@renderer/utils/calc'
import {
  getFilePath,
  getProcessDivertStatus,
  saveProcessDivertConfig,
  scanExeInFolder,
  setProcessDivertEnabled
} from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'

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

  useEffect(() => {
    const handler = (): void => {
      void mutateStatus()
      void mutateAppConfig()
    }
    window.electron.ipcRenderer.on('processDivertStatusUpdated', handler)
    return (): void => {
      window.electron.ipcRenderer.removeListener('processDivertStatusUpdated', handler)
    }
  }, [mutateStatus, mutateAppConfig])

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
    } catch (e) {
      notify(e, { variant: 'danger' })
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
    const picked = await getFilePath(['exe'], '选择需要分流的程序')
    if (picked && picked[0]) {
      const { merged } = mergeUniquePatterns(splitPatternList(editingRule.pattern), [picked[0]])
      setEditingRule({
        ...editingRule,
        matchType: 'path',
        pattern: joinPatternList(merged),
        name: editingRule.name || picked[0].split(/[\\/]/).pop() || ''
      })
    }
  }

  const handleScanFolder = async (): Promise<void> => {
    if (!editingRule) return
    setScanning(true)
    try {
      const result = await scanExeInFolder()
      if (!result) return
      if (result.files.length === 0) {
        notify('所选文件夹内未扫描到 .exe 文件', { variant: 'warning' })
        return
      }
      const { merged, added } = mergeUniquePatterns(
        splitPatternList(editingRule.pattern),
        result.files
      )
      const folderName = result.folder.split(/[\\/]/).filter(Boolean).pop() || ''
      setEditingRule({
        ...editingRule,
        matchType: 'path',
        pattern: joinPatternList(merged),
        name: editingRule.name || folderName
      })
      notify(`扫描完成：发现 ${result.files.length} 个 exe，新增 ${added} 项`, {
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
      <div className="p-3 space-y-3">
        {tunEnabled && (
          <Card className="border border-warning bg-warning/10">
            <Card.Content className="py-2.5 px-3 text-sm text-warning">
              当前已开启虚拟网卡 (Tun) 模式，为防止流量双重接管产生环路，WinDivert 进程分流已被互斥锁定。如需使用请先关闭虚拟网卡。
            </Card.Content>
          </Card>
        )}

        {status && !status.isAdmin && (
          <Card className="border border-danger bg-danger/10">
            <Card.Content className="py-2.5 px-3 text-sm text-danger">
              当前进程未具备管理员权限，无法加载 WinDivert 驱动。请以管理员身份启动 PrismClash。
            </Card.Content>
          </Card>
        )}

        <SettingCard header="WinDivert 透明进程分流（支持 IPv4 / IPv6）">
          <SettingItem
            compatKey="legacy"
            title="启用 WinDivert 进程分流"
            actions={
              <Chip size="sm" color={status?.running ? 'success' : 'default'} variant="soft">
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
          <SettingItem compatKey="legacy" title="引擎状态">
            <div className="flex flex-wrap items-center gap-3 text-sm text-default-500">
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
            </div>
          </SettingItem>
        </SettingCard>

        {status?.error && (
          <div className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger break-all">
            {status.error}
          </div>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between px-1">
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
            divertConfig.rules.map((rule, index) => (
              <Card key={rule.id} className="border border-divider">
                <Card.Content className="p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-base truncate">
                        {rule.name || rule.pattern}
                      </span>
                      <Chip size="sm" variant="soft">
                        <Chip.Label>{rule.matchType === 'path' ? '路径' : '进程名'}</Chip.Label>
                      </Chip>
                      {rule.includeChildren && (
                        <Chip size="sm" variant="tertiary">
                          <Chip.Label>含子进程</Chip.Label>
                        </Chip>
                      )}
                      <Chip size="sm" variant="tertiary">
                        <Chip.Label>{(rule.protocol || 'all').toUpperCase()}</Chip.Label>
                      </Chip>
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
                      {rule.action === 'proxy' && (() => {
                        const stat = status?.ruleStats?.[rule.id]
                        const up = stat?.uploadSpeed ?? 0
                        const down = stat?.downloadSpeed ?? 0
                        const active = up > 0 || down > 0
                        return (
                          <span
                            className={`inline-flex items-center gap-2 rounded-md px-2 py-0.5 text-sm tabular-nums ${
                              active ? 'bg-default-100 text-foreground' : 'text-default-400'
                            }`}
                          >
                            <span>↑ {calcTraffic(up)}/s</span>
                            <span>↓ {calcTraffic(down)}/s</span>
                          </span>
                        )
                      })()}
                    </div>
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

                  <div className="flex items-center justify-between gap-2 text-sm text-default-500">
                    <div className="min-w-0 flex-1 flex flex-wrap items-center gap-1.5">
                      {(() => {
                        const list = splitPatternList(rule.pattern)
                        const preview = list.slice(0, 3)
                        return (
                          <>
                            {preview.map((item) => (
                              <span
                                key={item}
                                title={item}
                                className="max-w-full truncate rounded bg-default-100 px-1.5 py-0.5 font-mono text-sm"
                              >
                                {item}
                              </span>
                            ))}
                            {list.length > 3 && (
                              <span className="shrink-0 text-sm text-default-400">
                                等 {list.length} 项
                              </span>
                            )}
                          </>
                        )
                      })()}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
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
                        onPress={() => void handleDeleteRule(rule.id)}
                      >
                        <LuTrash2 />
                      </Button>
                    </div>
                  </div>
                </Card.Content>
              </Card>
            ))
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
    </BasePage>
  )
}

export default ProcessDivert
