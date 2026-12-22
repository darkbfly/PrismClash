import { Accordion, Button, Card, Chip, Modal, Spinner } from '@heroui/react'
import React, { useMemo, useState } from 'react'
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
  const [pendingDefault, setPendingDefault] = useState<{ group: string; proxy: string } | null>(
    null
  )
  const [savingDefault, setSavingDefault] = useState(false)

  const currentSaved = useMemo(() => {
    const latest = appConfig?.portInstances?.find((item) => item.id === instance.id) ?? instance
    return {
      group: latest.defaultGroup || '',
      proxy: latest.defaultProxy || ''
    }
  }, [appConfig?.portInstances, instance])

  const hasUnsavedChanges =
    pendingDefault !== null &&
    (pendingDefault.group !== currentSaved.group || pendingDefault.proxy !== currentSaved.proxy)

  const defaultExpanded = useMemo(() => groups.slice(0, 2).map((g) => g.name), [groups])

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
          <Modal.Dialog className="w-180 max-w-[calc(100vw-32px)]">
            <Modal.Header className="app-drag flex items-center justify-between gap-2">
              <div>
                <Modal.Heading>{instance.name} · 节点与策略组</Modal.Heading>
                <p className="text-sm text-default-500">
                  {instance.listen || '127.0.0.1'}:{instance.port}
                </p>
              </div>
              <Button size="sm" variant="ghost" onPress={() => void mutate()}>
                刷新
              </Button>
            </Modal.Header>
            <Modal.Body className="py-3">
              {isLoading ? (
                <div className="flex items-center justify-center py-10 gap-2 text-sm">
                  <Spinner size="sm" />
                  <span>正在加载策略组...</span>
                </div>
              ) : error ? (
                <div className="rounded-lg bg-danger/10 p-3 text-sm text-danger">
                  读取实例策略组失败：{error instanceof Error ? error.message : String(error)}
                </div>
              ) : groups.length === 0 ? (
                <p className="py-8 text-center text-sm text-default-500">
                  当前实例暂无可切换的策略组
                </p>
              ) : (
                <Accordion allowsMultipleExpanded defaultExpandedKeys={defaultExpanded}>
                  {groups.map((group) => (
                    <Accordion.Item key={group.name} id={group.name}>
                      <Accordion.Heading>
                        <Accordion.Trigger className="flex w-full items-center justify-between gap-2 py-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="font-semibold truncate">{group.name}</span>
                            <Chip size="sm" variant="soft">
                              <Chip.Label>{group.type}</Chip.Label>
                            </Chip>
                            {group.now && (
                              <Chip size="sm" variant="primary">
                                <Chip.Label>{group.now}</Chip.Label>
                              </Chip>
                            )}
                          </div>
                          <Accordion.Indicator />
                        </Accordion.Trigger>
                      </Accordion.Heading>
                      <Accordion.Panel>
                        <Accordion.Body className="space-y-2 pb-3">
                          <div className="flex justify-end">
                            <Button
                              size="sm"
                              variant="secondary"
                              isDisabled={testingGroup === group.name}
                              onPress={() => void handleTestGroup(group)}
                            >
                              {testingGroup === group.name ? (
                                <Spinner size="sm" />
                              ) : (
                                <MdOutlineSpeed className="text-base" />
                              )}
                              测速本组
                            </Button>
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            {group.all.map((member) => {
                              const selected = group.now === member.name
                              const delay = getLatestDelay(member)
                              const isMemberTesting =
                                testingGroup === group.name || testingProxy === member.name
                              const isSwitching = switchingKey === `${group.name}::${member.name}`
                              return (
                                <Card
                                  key={member.name}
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
                                        disabled={isSwitching}
                                        className="min-w-0 flex-1 text-left"
                                        onClick={() => void handleSelectProxy(group.name, member.name)}
                                      >
                                        <div className="truncate text-base font-medium">
                                          {member.name}
                                        </div>
                                        <div className="text-sm text-default-500">
                                          {isSwitching ? '切换中...' : member.type}
                                        </div>
                                      </button>
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        isDisabled={isMemberTesting}
                                        className={`h-6 min-w-16 px-1.5 text-xs ${isMemberTesting ? 'text-default-500' : delayToneClass(delay)}`}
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
                                  </Card.Content>
                                </Card>
                              )
                            })}
                          </div>
                        </Accordion.Body>
                      </Accordion.Panel>
                    </Accordion.Item>
                  ))}
                </Accordion>
              )}
            </Modal.Body>
            <Modal.Footer className="flex items-center justify-between gap-2">
              <div className="min-w-0 text-xs text-default-500 truncate">
                {hasUnsavedChanges && pendingDefault
                  ? `待保存默认：${pendingDefault.group} → ${pendingDefault.proxy}`
                  : null}
              </div>
              <div className="flex items-center gap-2 shrink-0">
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
