import {
  Button,
  Card,
  Chip,
  Dropdown,
  Input,
  Label,
  ListBox,
  Modal,
  Select,
  Spinner,
  Surface,
  Switch
} from '@heroui/react'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { FaPlus } from 'react-icons/fa6'
import { LuLayers, LuPencil, LuPlay, LuRotateCw, LuSquare, LuTerminal, LuTrash2 } from 'react-icons/lu'
import { MdDeleteForever, MdOutlineSpeed } from 'react-icons/md'
import useSWR from 'swr'
import BasePage from '@renderer/components/base/base-page'
import ConfirmModal from '@renderer/components/base/base-confirm'
import InstanceProxiesDrawer from '@renderer/components/port-instances/instance-proxies-drawer'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useOverrideConfig } from '@renderer/hooks/use-override-config'
import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import { runDelayTestsWithConcurrency } from '@renderer/utils/delay-test'
import { calcTraffic } from '@renderer/utils/calc'
import {
  getPortInstanceLogs,
  getProfileProxyOptions,
  instanceGroupDelay,
  instanceProxyDelay,
  listInstanceStatuses,
  mihomoProxyDelay,
  restartPortInstance,
  savePortInstances,
  startPortInstance,
  stopPortInstance
} from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'

const statusLabelMap: Record<InstanceRuntimeState, string> = {
  running: '运行中',
  starting: '启动中',
  stopped: '已停止',
  error: '错误'
}

const statusColorMap: Record<InstanceRuntimeState, 'success' | 'warning' | 'default' | 'danger'> = {
  running: 'success',
  starting: 'warning',
  stopped: 'default',
  error: 'danger'
}

function createEmptyInstance(existing: PortInstanceConfig[]): PortInstanceConfig {
  const usedPorts = new Set(existing.map((i) => i.port))
  let nextPort = 20001
  while (usedPorts.has(nextPort) && nextPort < 65535) {
    nextPort++
  }
  return {
    id: `inst_${Date.now().toString(36)}`,
    name: `端口实例 ${existing.length + 1}`,
    enabled: true,
    port: nextPort,
    listen: '127.0.0.1',
    profileId: '',
    overrideIds: [],
    useProfileOverrides: true
  }
}

const PortInstances: React.FC = () => {
  const { appConfig, mutateAppConfig } = useAppConfig()
  const { profileConfig } = useProfileConfig()
  const { overrideConfig } = useOverrideConfig()
  const instances = appConfig?.portInstances ?? []
  const profiles = profileConfig?.items ?? []
  const overrides = overrideConfig?.items ?? []

  const { data: statuses = [], mutate: mutateStatuses } = useSWR(
    'port-instance-statuses',
    listInstanceStatuses,
    { refreshInterval: 1000, shouldRetryOnError: false }
  )

  const [editing, setEditing] = useState<PortInstanceConfig | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [proxiesTarget, setProxiesTarget] = useState<PortInstanceConfig | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<PortInstanceConfig | null>(null)
  const [logsModal, setLogsModal] = useState<{ id: string; name: string; lines: string[] } | null>(
    null
  )
  const logsPreRef = useRef<HTMLPreElement | null>(null)
  const logsAutoScrollRef = useRef(true)
  const [proxyDelays, setProxyDelays] = useState<Record<string, number>>({})
  const [testingDelays, setTestingDelays] = useState(false)
  const [testingProxyName, setTestingProxyName] = useState<string | null>(null)

  const { data: profileProxyOptions } = useSWR(
    editing?.profileId ? ['profile-proxy-options', editing.profileId] : null,
    () => getProfileProxyOptions(editing!.profileId),
    { shouldRetryOnError: false }
  )
  const selectGroups = useMemo(
    () =>
      (profileProxyOptions?.groups ?? []).filter(
        (g) => !g.type || g.type.toLowerCase() === 'select'
      ),
    [profileProxyOptions?.groups]
  )
  const activeGroup = useMemo(
    () =>
      editing?.defaultGroup
        ? profileProxyOptions?.groups.find((g) => g.name === editing.defaultGroup)
        : undefined,
    [editing?.defaultGroup, profileProxyOptions?.groups]
  )
  const candidateProxies = useMemo<string[]>(() => {
    if (!editing) return []
    if (activeGroup) return activeGroup.proxies
    return Array.from(
      new Set([
        ...(profileProxyOptions?.proxies ?? []).map((p) => p.name),
        ...selectGroups.flatMap((g) => g.proxies)
      ])
    )
  }, [editing, activeGroup, profileProxyOptions?.proxies, selectGroups])

  const sortedCandidateProxies = useMemo(() => {
    if (candidateProxies.length === 0) return []
    const score = (d: number | undefined): number => {
      if (d === undefined) return Number.MAX_SAFE_INTEGER - 1
      if (d <= 0) return Number.MAX_SAFE_INTEGER
      return d
    }
    return [...candidateProxies].sort((a, b) => score(proxyDelays[a]) - score(proxyDelays[b]))
  }, [candidateProxies, proxyDelays])

  const delayColorClass = (delay: number | undefined): string => {
    if (delay === undefined) return 'text-default-400'
    if (delay <= 0) return 'text-danger'
    if (delay < 200) return 'text-success'
    if (delay < 500) return 'text-warning'
    return 'text-danger'
  }

  const proxyTypeMap = useMemo(() => {
    const map = new Map<string, string>()
    if (!editing) return map
    for (const p of profileProxyOptions?.proxies ?? []) {
      map.set(p.name, p.type)
    }
    for (const g of profileProxyOptions?.groups ?? []) {
      if (g.type && !map.has(g.name)) {
        map.set(g.name, g.type)
      }
    }
    return map
  }, [editing, profileProxyOptions?.proxies, profileProxyOptions?.groups])

  const formatDelayLabel = (delay: number | undefined): string => {
    if (delay === undefined) return '测速'
    if (delay <= 0) return '超时'
    return `${delay} ms`
  }

  const handleTestSingleProxy = async (proxyName: string): Promise<void> => {
    if (!editing) return
    setTestingProxyName(proxyName)
    const savedInst = !isCreating ? instances.find((i) => i.id === editing.id) : undefined
    const canUseInstanceApi = Boolean(
      savedInst &&
        statusMap.get(savedInst.id)?.status === 'running' &&
        savedInst.profileId === editing.profileId
    )
    try {
      if (canUseInstanceApi) {
        const res = await instanceProxyDelay(editing.id, proxyName)
        setProxyDelays((prev) => ({ ...prev, [proxyName]: res.delay ?? 0 }))
        return
      }
      const res = await mihomoProxyDelay(proxyName)
      setProxyDelays((prev) => ({
        ...prev,
        [proxyName]: typeof res?.delay === 'number' && res.delay > 0 ? res.delay : 0
      }))
    } catch {
      setProxyDelays((prev) => ({ ...prev, [proxyName]: 0 }))
    } finally {
      setTestingProxyName(null)
    }
  }

  const handleTestCandidateProxies = async (): Promise<void> => {
    if (!editing || candidateProxies.length === 0) return
    setTestingDelays(true)
    const nextDelays: Record<string, number> = {}
    const savedInst = !isCreating ? instances.find((i) => i.id === editing.id) : undefined
    const canUseInstanceApi = Boolean(
      savedInst &&
        statusMap.get(savedInst.id)?.status === 'running' &&
        savedInst.profileId === editing.profileId
    )
    try {
      if (canUseInstanceApi) {
        if (editing.defaultGroup) {
          const result = await instanceGroupDelay(editing.id, editing.defaultGroup)
          for (const name of candidateProxies) {
            nextDelays[name] = result[name] ?? 0
          }
          setProxyDelays({ ...nextDelays })
        } else {
          let pendingBatch: Record<string, number> = {}
          let flushTimer: ReturnType<typeof setTimeout> | null = null
          const flushDelays = (): void => {
            if (flushTimer) {
              clearTimeout(flushTimer)
              flushTimer = null
            }
            if (Object.keys(pendingBatch).length === 0) return
            const batch = pendingBatch
            pendingBatch = {}
            setProxyDelays((prev) => ({ ...prev, ...batch }))
          }
          try {
            await runDelayTestsWithConcurrency(
              candidateProxies,
              appConfig?.delayTestConcurrency,
              async (name) => {
                try {
                  const res = await instanceProxyDelay(editing.id, name)
                  nextDelays[name] = res.delay ?? 0
                } catch {
                  nextDelays[name] = 0
                }
                pendingBatch[name] = nextDelays[name]
                if (!flushTimer) {
                  flushTimer = setTimeout(flushDelays, 120)
                }
              }
            )
          } finally {
            flushDelays()
          }
        }
        notify('节点测速完成', { variant: 'success' })
        return
      }

      let hitCount = 0
      await runDelayTestsWithConcurrency(
        candidateProxies,
        appConfig?.delayTestConcurrency,
        async (name) => {
          try {
            const res = await mihomoProxyDelay(name)
            if (typeof res?.delay === 'number' && res.delay > 0) {
              hitCount++
              nextDelays[name] = res.delay
            } else {
              nextDelays[name] = 0
            }
          } catch {
            // 主内核不包含该节点
          }
        }
      )
      if (hitCount > 0) {
        setProxyDelays(nextDelays)
        notify(`已通过主内核完成 ${hitCount} 个节点测速`, { variant: 'success' })
      } else {
        notify('当前实例尚未启动，请先保存并启动后再测速', { variant: 'warning' })
      }
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setTestingDelays(false)
    }
  }

  useEffect(() => {
    const handler = (): void => {
      void mutateStatuses()
    }
    const off = window.electron.ipcRenderer.on('portInstancesStatusUpdated', handler)
    return (): void => {
      off()
    }
  }, [mutateStatuses])

  const statusMap = new Map(statuses.map((s) => [s.id, s]))

  const persistInstances = async (next: PortInstanceConfig[]): Promise<void> => {
    setSaving(true)
    try {
      await savePortInstances(next)
      await mutateAppConfig()
      await mutateStatuses()
    } finally {
      setSaving(false)
    }
  }

  const handleOpenCreate = (): void => {
    const draft = createEmptyInstance(instances)
    if (profiles.length > 0) {
      draft.profileId = profileConfig?.current || profiles[0].id
    }
    setIsCreating(true)
    setProxyDelays({})
    setEditing(draft)
  }

  const handleSaveModal = async (): Promise<void> => {
    if (!editing) return
    try {
      const next = isCreating
        ? [...instances, editing]
        : instances.map((i) => (i.id === editing.id ? editing : i))
      await persistInstances(next)
      setEditing(null)
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  const handleToggleEnabled = async (inst: PortInstanceConfig, enabled: boolean): Promise<void> => {
    setBusyId(inst.id)
    try {
      const next = instances.map((i) => (i.id === inst.id ? { ...i, enabled } : i))
      await persistInstances(next)
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleAction = async (
    id: string,
    fn: (id: string) => Promise<void>
  ): Promise<void> => {
    setBusyId(id)
    try {
      await fn(id)
      await mutateStatuses()
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (inst: PortInstanceConfig): Promise<void> => {
    setBusyId(inst.id)
    try {
      await persistInstances(instances.filter((i) => i.id !== inst.id))
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setBusyId(null)
    }
  }

  const handleShowLogs = async (inst: PortInstanceConfig): Promise<void> => {
    try {
      const lines = await getPortInstanceLogs(inst.id)
      logsAutoScrollRef.current = true
      setLogsModal({ id: inst.id, name: inst.name, lines })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

  useEffect(() => {
    if (!logsModal) return
    const el = logsPreRef.current
    if (el && logsAutoScrollRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [logsModal])

  useEffect(() => {
    const instId = logsModal?.id
    if (!instId) return
    const timer = window.setInterval(() => {
      void getPortInstanceLogs(instId)
        .then((lines) => {
          setLogsModal((prev) => (prev && prev.id === instId ? { ...prev, lines } : prev))
        })
        .catch(() => {})
    }, 1500)
    return (): void => {
      window.clearInterval(timer)
    }
  }, [logsModal?.id])

  return (
    <BasePage
      title="多开端口"
      header={
        <Button size="sm" variant="primary" className="app-nodrag" onPress={handleOpenCreate}>
          <FaPlus className="text-xs" />
          新增端口实例
        </Button>
      }
    >
      <div className="p-4 space-y-4">
        <Card className="border border-divider">
          <Card.Content className="py-3 px-3.5 text-sm text-default-500 flex flex-wrap items-center justify-between gap-3">
            <span>
              每个端口实例运行独立的 Mihomo 内核进程与工作目录（各自占用约 20–50 MB 内存），支持绑定不同订阅与覆写。建议配合「进程分流」使用。
            </span>
            <div className="flex items-center gap-2 shrink-0">
              {(() => {
                const totalMem = statuses.reduce(
                  (sum, s) => sum + (s.status === 'running' ? (s.memoryBytes ?? 0) : 0),
                  0
                )
                return totalMem > 0 ? (
                  <Chip size="sm" variant="soft">
                    <Chip.Label>总内存 {calcTraffic(totalMem)}</Chip.Label>
                  </Chip>
                ) : null
              })()}
              <Chip size="sm" variant="soft">
                <Chip.Label>已配置 {instances.length} 个</Chip.Label>
              </Chip>
            </div>
          </Card.Content>
        </Card>

        {instances.length === 0 ? (
          <Card className="border border-dashed border-divider">
            <Card.Content className="py-12 flex flex-col items-center gap-3 text-center">
              <LuLayers className="text-3xl text-default-400" />
              <div className="text-base font-medium">尚未配置隔离端口实例</div>
              <div className="text-sm text-default-500">
                点击右上角「新增端口实例」，为不同订阅分配独立本地 Mixed 端口（如 20001 / 20002）
              </div>
              <Button size="sm" variant="primary" onPress={handleOpenCreate}>
                立即创建
              </Button>
            </Card.Content>
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {instances.map((inst) => {
              const rt = statusMap.get(inst.id)
              const state: InstanceRuntimeState = rt?.status ?? 'stopped'
              const profileName =
                profiles.find((p) => p.id === inst.profileId)?.name || inst.profileId || '未绑定订阅'
              const isBusy = busyId === inst.id

              return (
                <Card key={inst.id} className="border border-divider">
                  <Card.Content className="p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-md truncate">{inst.name}</span>
                        <Chip size="sm" color={statusColorMap[state]} variant="soft">
                          <Chip.Label>{statusLabelMap[state]}</Chip.Label>
                        </Chip>
                        <Chip size="sm" variant="tertiary">
                          <Chip.Label>
                            {inst.listen || '127.0.0.1'}:{inst.port}
                          </Chip.Label>
                        </Chip>
                        {rt?.pid && (
                          <span className="text-sm text-default-500">PID {rt.pid}</span>
                        )}
                        {state === 'running' && (() => {
                          const up = rt?.up ?? 0
                          const down = rt?.down ?? 0
                          const active = up > 0 || down > 0
                          const memBytes = rt?.memoryBytes
                          const cpuPct = rt?.cpuPercent
                          return (
                            <>
                              <span
                                className={`inline-flex items-center gap-2 rounded-md px-2 py-0.5 text-sm tabular-nums ${
                                  active ? 'bg-default-100 text-foreground' : 'text-default-400'
                                }`}
                              >
                                <span>↑ {calcTraffic(up)}/s</span>
                                <span>↓ {calcTraffic(down)}/s</span>
                              </span>
                              {(typeof cpuPct === 'number' || typeof memBytes === 'number') && (
                                <span className="inline-flex items-center gap-2 rounded-md bg-default-100 px-2 py-0.5 text-sm tabular-nums text-foreground">
                                  {typeof cpuPct === 'number' && (
                                    <span>CPU {cpuPct.toFixed(1)}%</span>
                                  )}
                                  {typeof memBytes === 'number' && (
                                    <span>内存 {calcTraffic(memBytes)}</span>
                                  )}
                                </span>
                              )}
                            </>
                          )
                        })()}
                      </div>
                      <Switch
                        size="sm"
                        aria-label={`启用 ${inst.name}`}
                        isSelected={inst.enabled}
                        isDisabled={isBusy || saving}
                        onChange={(v) => void handleToggleEnabled(inst, v)}
                      >
                        <Switch.Content>
                          <Switch.Control>
                            <Switch.Thumb />
                          </Switch.Control>
                        </Switch.Content>
                      </Switch>
                    </div>

                    <div className="flex items-center justify-between gap-x-4 gap-y-2 flex-wrap text-sm text-default-500">
                      <div className="flex items-center gap-3 flex-wrap">
                        <span>订阅：{profileName}</span>
                        {inst.defaultProxy && (
                          <span>
                            默认节点：{inst.defaultGroup ? `${inst.defaultGroup} → ` : ''}
                            {inst.defaultProxy}
                          </span>
                        )}
                        <span>
                          覆写：{inst.useProfileOverrides !== false ? '继承订阅覆写' : '仅独立覆写'}
                          {inst.overrideIds?.length ? ` + ${inst.overrideIds.length} 项` : ''}
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        {state === 'running' ? (
                          <>
                            <Button
                              size="sm"
                              variant="primary"
                              onPress={() => setProxiesTarget(inst)}
                            >
                              节点 / 策略组
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              isIconOnly
                              aria-label="重启实例"
                              isDisabled={isBusy}
                              onPress={() => void handleAction(inst.id, restartPortInstance)}
                            >
                              <LuRotateCw />
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              isIconOnly
                              aria-label="停止实例"
                              isDisabled={isBusy}
                              onPress={() => void handleAction(inst.id, stopPortInstance)}
                            >
                              <LuSquare />
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="sm"
                            variant="secondary"
                            isIconOnly
                            aria-label="启动实例"
                            isDisabled={isBusy}
                            onPress={() => void handleAction(inst.id, startPortInstance)}
                          >
                            <LuPlay />
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          isIconOnly
                          aria-label="查看日志"
                          onPress={() => void handleShowLogs(inst)}
                        >
                          <LuTerminal />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          isIconOnly
                          aria-label="编辑实例"
                          onPress={() => {
                            setIsCreating(false)
                            setProxyDelays({})
                            setEditing({ ...inst, overrideIds: [...(inst.overrideIds ?? [])] })
                          }}
                        >
                          <LuPencil />
                        </Button>
                        <Button
                          size="sm"
                          variant="danger-soft"
                          isIconOnly
                          aria-label="删除实例"
                          isDisabled={isBusy}
                          onPress={() => setDeleteTarget(inst)}
                        >
                          <LuTrash2 />
                        </Button>
                      </div>
                    </div>

                    {rt?.error && (
                      <div className="rounded bg-danger/10 px-2.5 py-1.5 text-sm text-danger break-all">
                        {rt.error}
                      </div>
                    )}
                  </Card.Content>
                </Card>
              )
            })}
          </div>
        )}
      </div>

      {editing && (
        <Modal>
          <Modal.Backdrop
            isOpen={true}
            onOpenChange={(open) => {
              if (!open) setEditing(null)
            }}
            variant="blur"
            className="top-12 h-[calc(100%-48px)]"
          >
            <Modal.Container scroll="inside" className="h-full">
              <Modal.Dialog className="w-170 max-w-[calc(100vw-32px)]">
                <Modal.Header className="app-drag">
                  <Modal.Heading>{isCreating ? '新增端口实例' : '编辑端口实例'}</Modal.Heading>
                </Modal.Header>
                <Modal.Body className="space-y-3 py-3">
                  <div className="space-y-1">
                    <Label className="block text-sm">实例名称</Label>
                    <Input
                      className="w-full"
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                      placeholder="例如：订阅 A - 20001"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="block text-sm">监听端口</Label>
                      <Input
                        className="w-full"
                        type="number"
                        value={String(editing.port)}
                        onChange={(e) =>
                          setEditing({ ...editing, port: parseInt(e.target.value, 10) || 0 })
                        }
                        placeholder="20001"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="block text-sm">监听地址</Label>
                      <Select
                        aria-label="监听地址"
                        value={editing.listen || '127.0.0.1'}
                        onChange={(val) => setEditing({ ...editing, listen: String(val) })}
                      >
                        <Select.Trigger>
                          <Select.Value>{editing.listen || '127.0.0.1'}</Select.Value>
                          <Select.Indicator />
                        </Select.Trigger>
                        <Select.Popover>
                          <ListBox>
                            <ListBox.Item id="127.0.0.1" textValue="127.0.0.1">
                              127.0.0.1 (仅本机)
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                            <ListBox.Item id="0.0.0.0" textValue="0.0.0.0">
                              0.0.0.0 (允许局域网)
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          </ListBox>
                        </Select.Popover>
                      </Select>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label className="block text-sm">绑定订阅</Label>
                    <Select
                      aria-label="绑定订阅"
                      value={editing.profileId || null}
                      onChange={(val) => {
                        setProxyDelays({})
                        setEditing({
                          ...editing,
                          profileId: String(val),
                          defaultGroup: undefined,
                          defaultProxy: undefined
                        })
                      }}
                    >
                      <Select.Trigger>
                        <Select.Value className="truncate whitespace-nowrap">
                          {profiles.find((p) => p.id === editing.profileId)?.name || '请选择订阅'}
                        </Select.Value>
                        <Select.Indicator />
                      </Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          {profiles.map((p) => (
                            <ListBox.Item key={p.id} id={p.id} textValue={p.name}>
                              {p.name}
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          ))}
                        </ListBox>
                      </Select.Popover>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-end justify-between gap-3 flex-wrap">
                      <div className="min-w-0 flex-1 space-y-1">
                        <Label className="block text-sm">默认策略组（可选）</Label>
                        <Select
                          aria-label="默认策略组"
                          value={editing.defaultGroup || '__auto__'}
                          onChange={(val) => {
                            const nextGroup = String(val) === '__auto__' ? undefined : String(val)
                            setProxyDelays({})
                            setEditing({
                              ...editing,
                              defaultGroup: nextGroup,
                              defaultProxy: undefined
                            })
                          }}
                        >
                          <Select.Trigger>
                            <Select.Value className="truncate whitespace-nowrap">
                              {editing.defaultGroup || '自动匹配 / GLOBAL'}
                            </Select.Value>
                            <Select.Indicator />
                          </Select.Trigger>
                          <Select.Popover>
                            <ListBox>
                              <ListBox.Item id="__auto__" textValue="自动匹配 / GLOBAL">
                                自动匹配 / GLOBAL
                                <ListBox.ItemIndicator />
                              </ListBox.Item>
                              {selectGroups.map((g) => (
                                <ListBox.Item key={g.name} id={g.name} textValue={g.name}>
                                  {g.name}
                                  <ListBox.ItemIndicator />
                                </ListBox.Item>
                              ))}
                            </ListBox>
                          </Select.Popover>
                        </Select>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {editing.defaultProxy && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onPress={() => setEditing({ ...editing, defaultProxy: undefined })}
                          >
                            清除默认
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="secondary"
                          isDisabled={testingDelays || candidateProxies.length === 0}
                          onPress={() => void handleTestCandidateProxies()}
                        >
                          {testingDelays ? (
                            <Spinner size="sm" />
                          ) : (
                            <MdOutlineSpeed className="text-base" />
                          )}
                          {testingDelays ? '测速中' : '测速本组'}
                        </Button>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <Label className="block text-sm">默认节点（可选）</Label>
                        <span className="truncate text-xs text-default-500">
                          {editing.defaultProxy ? `已选：${editing.defaultProxy}` : '沿用订阅默认'}
                        </span>
                      </div>
                      {sortedCandidateProxies.length === 0 ? (
                        <Surface
                          variant="secondary"
                          className="rounded-lg p-4 text-center text-sm text-default-500"
                        >
                          暂无可选节点，请先选择绑定订阅
                        </Surface>
                      ) : (
                        <div className="grid max-h-64 grid-cols-2 gap-2 overflow-y-auto pr-1">
                          {sortedCandidateProxies.map((proxyName) => {
                            const selected = editing.defaultProxy === proxyName
                            const delay = proxyDelays[proxyName]
                            const isMemberTesting = testingDelays || testingProxyName === proxyName
                            const proxyType = proxyTypeMap.get(proxyName) || 'Node'
                            return (
                              <Card
                                key={proxyName}
                                className={`cursor-pointer border transition-colors ${
                                  selected
                                    ? 'border-primary bg-primary/15'
                                    : 'border-divider hover:bg-default-100'
                                }`}
                              >
                                <Card.Content className="p-2.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <button
                                      type="button"
                                      className="min-w-0 flex-1 text-left"
                                      onClick={() =>
                                        setEditing({
                                          ...editing,
                                          defaultProxy: selected ? undefined : proxyName
                                        })
                                      }
                                    >
                                      <div className="truncate text-base font-medium">
                                        {proxyName}
                                      </div>
                                      <div className="text-sm text-default-500">{proxyType}</div>
                                    </button>
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      isDisabled={isMemberTesting}
                                      className={`h-6 min-w-16 px-1.5 text-xs ${
                                        isMemberTesting ? 'text-default-500' : delayColorClass(delay)
                                      }`}
                                      onPress={() => void handleTestSingleProxy(proxyName)}
                                    >
                                      {isMemberTesting ? (
                                        <span className="inline-flex items-center gap-1">
                                          <Spinner size="sm" />
                                          <span>测速中</span>
                                        </span>
                                      ) : (
                                        formatDelayLabel(delay)
                                      )}
                                    </Button>
                                  </div>
                                </Card.Content>
                              </Card>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center justify-between py-1">
                    <Label className="text-sm">继承全局与订阅自带覆写</Label>
                    <Switch
                      size="sm"
                      aria-label="继承全局与订阅自带覆写"
                      isSelected={editing.useProfileOverrides !== false}
                      onChange={(v) => setEditing({ ...editing, useProfileOverrides: v })}
                    >
                      <Switch.Content>
                        <Switch.Control>
                          <Switch.Thumb />
                        </Switch.Control>
                      </Switch.Content>
                    </Switch>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-sm">额外独立覆写（按顺序执行）</Label>
                    <Surface variant="secondary" className="rounded-lg p-2.5 space-y-1.5">
                      {(editing.overrideIds ?? []).map((ovId) => {
                        const ov = overrides.find((o) => o.id === ovId)
                        return (
                          <div key={ovId} className="flex items-center justify-between gap-2 text-sm">
                            <span className="truncate">{ov?.name || ovId}</span>
                            <Button
                              size="sm"
                              variant="danger-soft"
                              isIconOnly
                              className="h-6 min-w-6"
                              onPress={() =>
                                setEditing({
                                  ...editing,
                                  overrideIds: editing.overrideIds?.filter((id) => id !== ovId)
                                })
                              }
                            >
                              <MdDeleteForever />
                            </Button>
                          </div>
                        )
                      })}
                      <Dropdown>
                        <Dropdown.Trigger className="block">
                          <Button fullWidth size="sm" variant="secondary">
                            <FaPlus className="text-xs" />
                            添加覆写
                          </Button>
                        </Dropdown.Trigger>
                        <Dropdown.Popover>
                          <Dropdown.Menu
                            onAction={(key) => {
                              const id = String(key)
                              if (!editing.overrideIds?.includes(id)) {
                                setEditing({
                                  ...editing,
                                  overrideIds: [...(editing.overrideIds ?? []), id]
                                })
                              }
                            }}
                          >
                            {overrides
                              .filter((o) => !editing.overrideIds?.includes(o.id))
                              .map((o) => (
                                <Dropdown.Item key={o.id} id={o.id} textValue={o.name}>
                                  {o.name}
                                </Dropdown.Item>
                              ))}
                          </Dropdown.Menu>
                        </Dropdown.Popover>
                      </Dropdown>
                    </Surface>
                  </div>
                </Modal.Body>
                <Modal.Footer>
                  <Button variant="secondary" onPress={() => setEditing(null)}>
                    取消
                  </Button>
                  <Button variant="primary" isDisabled={saving} onPress={() => void handleSaveModal()}>
                    保存并应用
                  </Button>
                </Modal.Footer>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      )}

      {proxiesTarget && (
        <InstanceProxiesDrawer instance={proxiesTarget} onClose={() => setProxiesTarget(null)} />
      )}

      {logsModal && (
        <Modal>
          <Modal.Backdrop
            isOpen={true}
            onOpenChange={(open) => {
              if (!open) setLogsModal(null)
            }}
            variant="blur"
            className="top-12 h-[calc(100%-48px)]"
          >
            <Modal.Container scroll="inside" className="h-full">
              <Modal.Dialog className="w-170 max-w-[calc(100vw-32px)]">
                <Modal.Header className="app-drag">
                  <Modal.Heading>{logsModal.name} · 最近日志</Modal.Heading>
                </Modal.Header>
                <Modal.Body>
                  <pre
                    ref={logsPreRef}
                    onScroll={(e) => {
                      const el = e.currentTarget
                      logsAutoScrollRef.current =
                        el.scrollHeight - el.scrollTop - el.clientHeight <= 24
                    }}
                    className="max-h-96 overflow-auto rounded-lg bg-default-100 p-3 text-sm font-mono whitespace-pre-wrap break-all"
                  >
                    {logsModal.lines.length > 0 ? logsModal.lines.join('\n') : '暂无日志输出'}
                  </pre>
                </Modal.Body>
                <Modal.Footer>
                  <Button variant="secondary" onPress={() => setLogsModal(null)}>
                    关闭
                  </Button>
                </Modal.Footer>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      )}
      {deleteTarget && (
        <ConfirmModal
          title="删除端口实例"
          description={`确定要删除端口实例「${deleteTarget.name}」（端口 ${deleteTarget.port}）吗？`}
          confirmText="删除"
          onChange={(open) => {
            if (!open) setDeleteTarget(null)
          }}
          onConfirm={() => handleDelete(deleteTarget)}
        />
      )}
    </BasePage>
  )
}

export default PortInstances
