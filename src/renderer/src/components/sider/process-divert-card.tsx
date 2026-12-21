import { Button, Card } from '@heroui/react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import React, { useEffect, useState } from 'react'
import { LuGitFork } from 'react-icons/lu'
import { useLocation } from 'react-router-dom'
import useSWR from 'swr'
import BorderSwitch from '@renderer/components/base/border-swtich'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useControledMihomoConfig } from '@renderer/hooks/use-controled-mihomo-config'
import { getProcessDivertStatus, setProcessDivertEnabled } from '@renderer/utils/ipc'
import { notify } from '@renderer/utils/notification'
import SiderItem from './sider-item'

interface Props {
  iconOnly?: boolean
  expanded?: boolean
}

const ProcessDivertCard: React.FC<Props> = ({ iconOnly, expanded }) => {
  const { appConfig, mutateAppConfig } = useAppConfig()
  const { controledMihomoConfig } = useControledMihomoConfig()
  const {
    processDivertCardStatus = 'col-span-1',
    processDivert,
    disableAnimation = false
  } = appConfig || {}
  const { tun } = controledMihomoConfig || {}
  const location = useLocation()
  const match = location.pathname.includes('/process-divert')
  const [busy, setBusy] = useState(false)

  const { data: status, mutate } = useSWR('process-divert-status', getProcessDivertStatus, {
    refreshInterval: 5000,
    shouldRetryOnError: false
  })

  useEffect(() => {
    const handler = (): void => {
      void mutate()
      void mutateAppConfig()
    }
    window.electron.ipcRenderer.on('processDivertStatusUpdated', handler)
    return (): void => {
      window.electron.ipcRenderer.removeListener('processDivertStatusUpdated', handler)
    }
  }, [mutate, mutateAppConfig])

  const enabled = Boolean(status?.running || processDivert?.enabled)

  const onChange = async (next: boolean): Promise<void> => {
    setBusy(true)
    try {
      const nextStatus = await setProcessDivertEnabled(next)
      await mutate(nextStatus, false)
      await mutateAppConfig()
    } catch (e) {
      notify(e, { variant: 'danger' })
      await mutate().catch(() => {})
      mutateAppConfig()
    } finally {
      setBusy(false)
    }
  }

  const {
    attributes,
    listeners,
    setNodeRef,
    transform: tf,
    transition,
    isDragging
  } = useSortable({ id: 'processDivert' })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null

  const control = (
    <BorderSwitch
      isShowBorder={match && enabled}
      isSelected={enabled}
      isDisabled={busy || Boolean(tun?.enable)}
      onValueChange={onChange}
    />
  )

  if (iconOnly) {
    return (
      <SiderItem
        className={processDivertCardStatus}
        title="进程分流"
        route="/process-divert"
        icon={<LuGitFork className="text-[20px]" />}
        expanded={expanded}
      >
        {control}
      </SiderItem>
    )
  }

  return (
    <div
      ref={setNodeRef}
      style={{
        position: 'relative',
        transform: CSS.Transform.toString(transform),
        transition,
        zIndex: isDragging ? 'calc(infinity)' : undefined
      }}
      className={`${processDivertCardStatus} process-divert-card`}
    >
      <Card
        {...attributes}
        {...listeners}
        className={[
          'w-full',
          `${match ? 'bg-primary' : 'hover:bg-primary/30'} ${isDragging ? `${disableAnimation ? '' : 'scale-[0.95]'} tap-highlight-transparent` : ''}`
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <Card.Content className="pb-1 pt-0 px-0 overflow-y-visible">
          <div className="flex justify-between">
            <Button
              isIconOnly
              variant="secondary"
              data-color="default"
              className="bg-transparent pointer-events-none"
            >
              <LuGitFork
                className={`${match ? 'text-primary-foreground' : 'text-foreground'} text-[24px] font-bold`}
              />
            </Button>
            {control}
          </div>
        </Card.Content>
        <Card.Footer className="pt-1">
          <h3
            className={`text-md font-bold ${match ? 'text-primary-foreground' : 'text-foreground'}`}
          >
            进程分流
          </h3>
        </Card.Footer>
      </Card>
    </div>
  )
}

export default ProcessDivertCard
