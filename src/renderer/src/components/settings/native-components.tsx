import { Button, Chip } from '@heroui/react'
import React, { useEffect, useState } from 'react'
import SettingCard from '../base/base-setting-card'
import SettingItem from '../base/base-setting-item'
import {
  checkNativeUpdates,
  getLocalNativeStates,
  resetNativeComponent,
  upgradeAllNativeComponents,
  upgradeNativeComponent
} from '@renderer/utils/ipc'
import { platform } from '@renderer/utils/init'
import { notify } from '@renderer/utils/notification'

const NativeComponentsConfig: React.FC = () => {
  const [summary, setSummary] = useState<NativeUpdateSummary>({ items: [] })
  const [checking, setChecking] = useState(false)
  const [upgrading, setUpgrading] = useState<string | null>(null)

  useEffect(() => {
    if (platform !== 'win32') return
    void getLocalNativeStates()
      .then(setSummary)
      .catch(() => {})
  }, [])

  if (platform !== 'win32') {
    return null
  }

  const updatableCount = summary.items.filter((item) => item.hasUpdate).length

  const handleCheck = async (): Promise<void> => {
    try {
      setChecking(true)
      const res = await checkNativeUpdates()
      setSummary(res)
      const count = res.items.filter((item) => item.hasUpdate).length
      if (count > 0) {
        notify(`发现 ${count} 个可升级的 Native 组件`, { variant: 'success' })
      } else {
        notify('全部 Native 组件均为最新版本', { variant: 'success' })
      }
    } catch (e) {
      notify(`检查 Native 组件更新失败\n${e}`, { variant: 'danger' })
    } finally {
      setChecking(false)
    }
  }

  const handleUpgradeOne = async (component: NativeComponentId): Promise<void> => {
    try {
      setUpgrading(component)
      const updated = await upgradeNativeComponent(component)
      setSummary((prev) => ({
        ...prev,
        items: prev.items.map((item) => (item.component === component ? updated : item))
      }))
      notify(`${updated.label} 已升级至 ${updated.currentVersion}`, { variant: 'success' })
    } catch (e) {
      notify(`升级 ${component} 失败\n${e}`, { variant: 'danger' })
    } finally {
      setUpgrading(null)
    }
  }

  const handleUpgradeAll = async (): Promise<void> => {
    try {
      setUpgrading('all')
      const res = await upgradeAllNativeComponents()
      setSummary(res)
      notify('Native 组件已全部升级完成', { variant: 'success' })
    } catch (e) {
      notify(`批量升级 Native 组件失败\n${e}`, { variant: 'danger' })
    } finally {
      setUpgrading(null)
    }
  }

  const handleReset = async (component: NativeComponentId): Promise<void> => {
    try {
      setUpgrading(component)
      const resetItem = await resetNativeComponent(component)
      setSummary((prev) => ({
        ...prev,
        items: prev.items.map((item) => (item.component === component ? resetItem : item))
      }))
      notify(`${resetItem.label} 已还原为内置版本`, { variant: 'success' })
    } catch (e) {
      notify(`还原 ${component} 失败\n${e}`, { variant: 'danger' })
    } finally {
      setUpgrading(null)
    }
  }

  return (
    <SettingCard>
      <SettingItem
        compatKey="legacy"
        title="Native 组件独立升级"
        actions={
          <span className="ml-2.5 text-xs text-default-400">
            无需升级整包，单独更新 divert / service / run
          </span>
        }
        divider
      >
        <div className="flex items-center gap-2">
          {updatableCount > 0 && (
            <Button
              size="sm"
              variant="primary"
              isDisabled={checking || upgrading !== null}
              onPress={handleUpgradeAll}
            >
              {upgrading === 'all' ? '升级中...' : `全部升级 (${updatableCount})`}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            isDisabled={checking || upgrading !== null}
            onPress={handleCheck}
          >
            {checking ? '检查中...' : '检查更新'}
          </Button>
        </div>
      </SettingItem>

      {summary.items.map((item, idx) => (
        <SettingItem
          key={item.component}
          compatKey="legacy"
          title={item.label}
          divider={idx < summary.items.length - 1}
          actions={
            <div className="flex items-center gap-2 ml-2.5">
              <Chip size="sm" variant="soft" color={item.currentSource === 'updated' ? 'accent' : 'default'}>
                {item.currentSource === 'updated'
                  ? `热更新 · ${item.currentVersion}`
                  : item.currentVersion && item.currentVersion !== '内置版本'
                    ? `内置 · ${item.currentVersion}`
                    : '内置版本'}
              </Chip>
              {item.hasUpdate && item.latestVersion && (
                <Chip size="sm" variant="soft" color="warning">
                  新版本 {item.latestVersion}
                </Chip>
              )}
            </div>
          }
        >
          <div className="flex items-center gap-2">
            {item.currentSource === 'updated' && (
              <Button
                size="sm"
                variant="ghost"
                isDisabled={checking || upgrading !== null}
                onPress={() => handleReset(item.component)}
              >
                还原内置
              </Button>
            )}
            {item.hasUpdate && (
              <Button
                size="sm"
                variant="primary"
                isDisabled={checking || upgrading !== null}
                onPress={() => handleUpgradeOne(item.component)}
              >
                {upgrading === item.component ? '升级中...' : '升级'}
              </Button>
            )}
          </div>
        </SettingItem>
      ))}
    </SettingCard>
  )
}

export default NativeComponentsConfig
