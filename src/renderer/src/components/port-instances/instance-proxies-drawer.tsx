import { Button, Card, Chip, Modal, Spinner } from '@heroui/react'
import React, { useEffect, useState } from 'react'
import { IoIosArrowBack } from 'react-icons/io'
import { MdOutlineSpeed } from 'react-icons/md'
import useSWR from 'swr'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import {
  instanceChangeProxy,
  instanceGroupDelay,
  instanceGroups,
  instanceProxyDelay,
  savePortInstances
} from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'

interface Props {
  instance: PortInstanceConfig
  onClose: () => void
}

function getLatestDelay(proxy: ControllerProxiesDetail | ControllerGroupDetail): number | undefined {
  if (!proxy.history?.length) return undefined
  return proxy.history[proxy.history.length - 1].delay
}

function delayToneClass(delay: number | undefined): string {
  if (delay === undefined) return 'text-default-400'
  if (delay === 0) return 'text-danger'
  if (delay < 200) return 'text-success'
  if (delay < 500) return 'text-warning'
  return 'text-danger'
}

const InstanceProxiesDrawer: React.FC<Props> = ({ instance, onClose }) => {
  const { appConfig, mutateAppConfig } = useAppConfig()
  const {
    data: groups = [],
    isLoading,
    error,
    mutate
  } = useSWR(['instance-groups', instance.id], () => instanceGroups(instance.id), {
    refreshInterval: 5000,
    shouldRetryOnError: false
  })
  const [testingGroup, setTestingGroup] = useState<string | null>(null)
  const [testingProxy, setTestingProxy] = useState<string | null>(null)
  const [switchingKey, setSwitchingKey] = useState<string | null>(null)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [initializedExpand, setInitializedExpand] = useState(false)
  const [pendingDefault, setPendingDefault] = useState<{ group: string; proxy: string } | null>(
    null
  )
  const [savingDefault, setSavingDefault] = useState(false)

  useEffect(() => {
    if (initializedExpand || groups.length === 0) return
    const initial: Record<string, boolean> = {}
    for (const g of groups.slice(0, 2)) {
      initial[g.name] = true
    }
    setExpandedGroups(initial)
    setInitializedExpand(true)
  }, [groups, initializedExpand])

  const currentSaved = (() => {
    const latest = appConfig?.portInstances?.find((item) => item.id === instance.id) ?? instance
    return {
      group: latest.defaultGroup || '',
      proxy: latest.defaultProxy || ''
    }
  })()

  const hasUnsavedChanges =
    pendingDefault !== null &&
    (pendingDefault.group !== currentSaved.group || pendingDefault.proxy !== currentSaved.proxy)

  const toggleGroup = (groupName: string): void => {
    setExpandedGroups((prev) => ({ ...prev, [groupName]: !prev[groupName] }))
  }

  const handleSelectProxy = async (groupName: string, proxyName: string): Promise<void> => {
    const key = `${groupName}::${proxyName}`
    setSwitchingKey(key)
    try {
      await instanceChangeProxy(instance.id, groupName, proxyName)
      setPendingDefault({ group: groupName, proxy: proxyName })
      await mutate()
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setSwitchingKey(null)
    }
  }

  const handleSaveDefault = async (): Promise<void> => {
    if (!pendingDefault) return
    setSavingDefault(true)
    try {
      const currentList = appConfig?.portInstances ?? []
      if (currentList.some((item) => item.id === instance.id)) {
        const nextList = currentList.map((item) =>
          item.id === instance.id
            ? { ...item, defaultGroup: pendingDefault.group, defaultProxy: pendingDefault.proxy }
            : item
        )
        await savePortInstances(nextList)
        await mutateAppConfig()
      }
      setPendingDefault(null)
      notify(`已保存默认节点：${pendingDefault.group} → ${pendingDefault.proxy}`, {
        variant: 'success'
      })
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setSavingDefault(false)
    }
  }

  const handleTestGroup = async (group: ControllerMixedGroup): Promise<void> => {
    setTestingGroup(group.name)
    try {
      await instanceGroupDelay(instance.id, group.name, group.testUrl)
      await mutate()
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setTestingGroup(null)
    }
  }

  const handleTestProxy = async (
    proxy: ControllerProxiesDetail | ControllerGroupDetail,
    testUrl?: string
  ): Promise<void> => {
    setTestingProxy(proxy.name)
    try {
      const provider = 'provider-name' in proxy ? proxy['provider-name'] : undefined
      await instanceProxyDelay(instance.id, proxy.name, testUrl, provider)
      await mutate()
    } catch (e) {
      notify(e, { variant: 'danger' })
    } finally {
      setTestingProxy(null)
    }
  }

  return (
    <Modal>
      <Modal.Backdrop
        isOpen={true}
        onOpenChange={(open) => {
          if (!open) onClose()
        }}
        variant="blur"
        className="top-12 h-[calc(100%-48px)]"
      >
        <Modal.Container scroll="inside" className="h-full">
          <Modal.Dialog className="w-180 max-w-[calc(100vw-32px)] overflow-hidden p-0">
            <Modal.Header className="app-drag flex flex-row items-center justify-between gap-3 border-b border-divider/60 px-5 py-3.5 text-left">
              <div className="min-w-0">
                <Modal.Heading className="truncate text-base font-semibold">
                  {instance.name} · 节点与策略组
                </Modal.Heading>
                <p className="text-xs text-default-500">
                  {instance.listen || '127.0.0.1'}:{instance.port}
                </p>
              </div>
            </Modal.Header>
            <Modal.Body className="space-y-2.5 bg-default-50/40 px-4 py-3">
              {isLoading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-sm text-default-500">
                  <Spinner size="sm" />
                  <span>正在加载策略组...</span>
                </div>
              ) : error ? (
                <div className="rounded-xl bg-danger/10 p-3 text-sm text-danger">
                  读取实例策略组失败：{error instanceof Error ? error.message : String(error)}
                </div>
              ) : groups.length === 0 ? (
                <p className="py-10 text-center text-sm text-default-500">
                  当前实例暂无可切换的策略组
                </p>
              ) : (
                groups.map((group) => {
                  const isOpen = Boolean(expandedGroups[group.name])
                  const isGroupTesting = testingGroup === group.name
                  return (
                    <Card
                      key={group.name}
                      className="w-full overflow-hidden rounded-xl border border-divider shadow-sm"
                    >
                      <button
                        type="button"
                        onClick={() => toggleGroup(group.name)}
                        className="flex h-14 w-full items-center justify-between gap-3 px-3.5 text-left transition-colors hover:bg-default-100/70"
                      >
                        <div className="flex min-w-0 flex-col justify-center">
                          <div className="truncate text-base font-semibold leading-5">
                            <span className="flag-emoji">{group.name}</span>
                          </div>
                          <div className="truncate text-xs leading-4 text-default-500">
                            <span>{group.type}</span>
                            {group.now ? (
                              <span className="flag-emoji ml-1.5 inline-block">{group.now}</span>
                            ) : null}
                          </div>
                        </div>
                        <div
                          className="flex shrink-0 items-center gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                          onPointerDown={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                        >
                          <Chip size="sm" data-color="default" variant="soft">
                            <Chip.Label>{group.all.length}</Chip.Label>
                          </Chip>
                          <Button
                            size="sm"
                            isIconOnly
                            variant="ghost"
                            aria-label="测速本组"
                            isDisabled={isGroupTesting}
                            onPress={() => void handleTestGroup(group)}
                          >
                            {isGroupTesting ? (
                              <Spinner size="sm" />
                            ) : (
                              <MdOutlineSpeed className="text-lg text-default-500" />
                            )}
                          </Button>
                          <Button
                            size="sm"
                            isIconOnly
                            variant="ghost"
                            aria-label={isOpen ? '收起策略组' : '展开策略组'}
                            onPress={() => toggleGroup(group.name)}
                          >
                            <IoIosArrowBack
                              className={`text-base text-default-500 transition-transform duration-200 ${
                                isOpen ? '-rotate-90' : ''
                              }`}
                            />
                          </Button>
                        </div>
                      </button>

                      {isOpen && (
                        <div className="border-t border-divider/60 bg-default-50/50 p-2.5">
                          <div className="grid grid-cols-2 gap-2">
                            {group.all.map((member) => {
                              const selected = group.now === member.name
                              const delay = getLatestDelay(member)
                              const isMemberTesting =
                                isGroupTesting || testingProxy === member.name
                              const isSwitching = switchingKey === `${group.name}::${member.name}`
                              return (
                                <div
                                  key={member.name}
                                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors ${
                                    selected
                                      ? 'border-primary bg-primary/15'
                                      : 'border-divider bg-background hover:bg-default-100'
                                  }`}
                                >
                                  <button
                                    type="button"
                                    disabled={isSwitching}
                                    className="min-w-0 flex-1 text-left"
                                    onClick={() => void handleSelectProxy(group.name, member.name)}
                                  >
                                    <div className="truncate text-sm font-medium leading-5">
                                      <span className="flag-emoji">{member.name}</span>
                                    </div>
                                    <div className="truncate text-xs leading-4 text-default-500">
                                      {isSwitching ? '切换中...' : member.type}
                                    </div>
                                  </button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    isDisabled={isMemberTesting}
                                    className={`h-6 min-w-14 shrink-0 px-1.5 text-xs tabular-nums ${
                                      isMemberTesting ? 'text-default-500' : delayToneClass(delay)
                                    }`}
                                    onPress={() => void handleTestProxy(member, group.testUrl)}
                                  >
                                    {isMemberTesting ? (
                                      <span className="inline-flex items-center gap-1">
                                        <Spinner size="sm" />
                                        <span>测速中</span>
                                      </span>
                                    ) : delay === undefined ? (
                                      '测速'
                                    ) : delay === 0 ? (
                                      '超时'
                                    ) : (
                                      `${delay} ms`
                                    )}
                                  </Button>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </Card>
                  )
                })
              )}
            </Modal.Body>
            <Modal.Footer className="flex items-center justify-between gap-2 border-t border-divider/60 px-5 py-3">
              <div className="min-w-0 truncate text-xs text-default-500">
                {hasUnsavedChanges && pendingDefault
                  ? `待保存默认：${pendingDefault.group} → ${pendingDefault.proxy}`
                  : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {hasUnsavedChanges && (
                  <Button
                    variant="primary"
                    isPending={savingDefault}
                    isDisabled={savingDefault}
                    onPress={() => void handleSaveDefault()}
                  >
                    保存
                  </Button>
                )}
                <Button variant="secondary" onPress={onClose}>
                  关闭
                </Button>
              </div>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  )
}

export default InstanceProxiesDrawer
