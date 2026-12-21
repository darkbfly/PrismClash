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
  Surface,
  Switch
} from '@heroui/react'
import React, { useEffect, useState } from 'react'
import { FaPlus } from 'react-icons/fa6'
import { LuLayers, LuPencil, LuPlay, LuRotateCw, LuSquare, LuTerminal, LuTrash2 } from 'react-icons/lu'
import { MdDeleteForever } from 'react-icons/md'
import useSWR from 'swr'
import BasePage from '@renderer/components/base/base-page'
import InstanceProxiesDrawer from '@renderer/components/port-instances/instance-proxies-drawer'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useOverrideConfig } from '@renderer/hooks/use-override-config'
import { useProfileConfig } from '@renderer/hooks/use-profile-config'
import {
  getPortInstanceLogs,
  listInstanceStatuses,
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
    { refreshInterval: 3000, shouldRetryOnError: false }
  )

  const [editing, setEditing] = useState<PortInstanceConfig | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [proxiesTarget, setProxiesTarget] = useState<PortInstanceConfig | null>(null)
  const [logsModal, setLogsModal] = useState<{ name: string; lines: string[] } | null>(null)

  useEffect(() => {
    const handler = (): void => {
      void mutateStatuses()
    }
    window.electron.ipcRenderer.on('portInstancesStatusUpdated', handler)
    return (): void => {
      window.electron.ipcRenderer.removeListener('portInstancesStatusUpdated', handler)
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
      setLogsModal({ name: inst.name, lines })
    } catch (e) {
      notify(e, { variant: 'danger' })
    }
  }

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
      <div className="p-3 space-y-3">
        <Card className="border border-divider">
          <Card.Content className="py-2.5 px-3 text-xs text-default-500 flex items-center justify-between gap-2">
            <span>
              每个端口实例运行独立的 Mihomo 内核进程与工作目录（各自占用约 20–50 MB 内存），支持绑定不同订阅与覆写。建议配合「进程分流」使用。
            </span>
            <Chip size="sm" variant="soft">
              <Chip.Label>已配置 {instances.length} 个</Chip.Label>
            </Chip>
          </Card.Content>
        </Card>

        {instances.length === 0 ? (
          <Card className="border border-dashed border-divider">
            <Card.Content className="py-12 flex flex-col items-center gap-3 text-center">
              <LuLayers className="text-3xl text-default-400" />
              <div className="text-sm font-medium">尚未配置隔离端口实例</div>
              <div className="text-xs text-default-500">
                点击右上角「新增端口实例」，为不同订阅分配独立本地 Mixed 端口（如 20001 / 20002）
              </div>
              <Button size="sm" variant="primary" onPress={handleOpenCreate}>
                立即创建
              </Button>
            </Card.Content>
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-2.5">
            {instances.map((inst) => {
              const rt = statusMap.get(inst.id)
              const state: InstanceRuntimeState = rt?.status ?? 'stopped'
              const profileName =
                profiles.find((p) => p.id === inst.profileId)?.name || inst.profileId || '未绑定订阅'
              const isBusy = busyId === inst.id

              return (
                <Card key={inst.id} className="border border-divider">
                  <Card.Content className="p-3 space-y-2">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-base truncate">{inst.name}</span>
                        <Chip size="sm" color={statusColorMap[state]} variant="soft">
                          <Chip.Label>{statusLabelMap[state]}</Chip.Label>
                        </Chip>
                        <Chip size="sm" variant="tertiary">
                          <Chip.Label>
                            {inst.listen || '127.0.0.1'}:{inst.port}
                          </Chip.Label>
                        </Chip>
                        {rt?.pid && (
                          <span className="text-xs text-default-500">PID {rt.pid}</span>
                        )}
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

                    <div className="flex items-center justify-between gap-2 flex-wrap text-xs text-default-500">
                      <div className="flex items-center gap-3 flex-wrap">
                        <span>订阅：{profileName}</span>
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
                          onPress={() => void handleDelete(inst)}
                        >
                          <LuTrash2 />
                        </Button>
                      </div>
                    </div>

                    {rt?.error && (
                      <div className="rounded bg-danger/10 px-2.5 py-1.5 text-xs text-danger break-all">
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
              <Modal.Dialog className="w-130 max-w-[calc(100vw-32px)]">
                <Modal.Header className="app-drag">
                  <Modal.Heading>{isCreating ? '新增端口实例' : '编辑端口实例'}</Modal.Heading>
                </Modal.Header>
                <Modal.Body className="space-y-3 py-3">
                  <div className="space-y-1">
                    <Label className="text-xs">实例名称</Label>
                    <Input
                      value={editing.name}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                      placeholder="例如：订阅 A - 20001"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="text-xs">监听端口</Label>
                      <Input
                        type="number"
                        value={String(editing.port)}
                        onChange={(e) =>
                          setEditing({ ...editing, port: parseInt(e.target.value, 10) || 0 })
                        }
                        placeholder="20001"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">监听地址</Label>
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
                    <Label className="text-xs">绑定订阅</Label>
                    <Select
                      aria-label="绑定订阅"
                      value={editing.profileId || null}
                      onChange={(val) => setEditing({ ...editing, profileId: String(val) })}
                    >
                      <Select.Trigger>
                        <Select.Value>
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
                    <Label className="text-xs">额外独立覆写（按顺序执行）</Label>
                    <Surface variant="secondary" className="rounded-lg p-2 space-y-1">
                      {(editing.overrideIds ?? []).map((ovId) => {
                        const ov = overrides.find((o) => o.id === ovId)
                        return (
                          <div key={ovId} className="flex items-center justify-between gap-2 text-xs">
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
                  <pre className="max-h-96 overflow-auto rounded-lg bg-default-100 p-3 text-xs font-mono whitespace-pre-wrap break-all">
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
    </BasePage>
  )
}

export default PortInstances
