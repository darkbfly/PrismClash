import { Button, Card, Chip } from '@heroui/react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import React, { useEffect } from 'react'
import { LuLayers } from 'react-icons/lu'
import { useLocation } from 'react-router-dom'
import useSWR from 'swr'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { listInstanceStatuses } from '@renderer/utils/ipc'
import SiderItem from './sider-item'

interface Props {
  iconOnly?: boolean
  expanded?: boolean
}

const PortInstanceCard: React.FC<Props> = ({ iconOnly, expanded }) => {
  const { appConfig } = useAppConfig()
  const {
    portInstanceCardStatus = 'col-span-1',
    portInstances = [],
    disableAnimation = false
  } = appConfig || {}
  const location = useLocation()
  const match = location.pathname.includes('/port-instances')
  const { data: statuses = [], mutate } = useSWR('port-instance-statuses', listInstanceStatuses, {
    refreshInterval: 5000,
    shouldRetryOnError: false
  })

  useEffect(() => {
    const handler = (): void => {
      void mutate()
    }
    window.electron.ipcRenderer.on('portInstancesStatusUpdated', handler)
    return (): void => {
      window.electron.ipcRenderer.removeListener('portInstancesStatusUpdated', handler)
    }
  }, [mutate])

  const runningCount = statuses.filter((s) => s.status === 'running').length
  const totalCount = portInstances.length

  const {
    attributes,
    listeners,
    setNodeRef,
    transform: tf,
    transition,
    isDragging
  } = useSortable({ id: 'portInstance' })
  const transform = tf ? { x: tf.x, y: tf.y, scaleX: 1, scaleY: 1 } : null

  if (iconOnly) {
    return (
      <SiderItem
        className={portInstanceCardStatus}
        title="多开端口"
        route="/port-instances"
        icon={<LuLayers className="text-[20px]" />}
        expanded={expanded}
      />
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
      className={`${portInstanceCardStatus} port-instance-card`}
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
              <LuLayers
                className={`${match ? 'text-primary-foreground' : 'text-foreground'} text-[24px] font-bold`}
              />
            </Button>
            <Chip
              size="sm"
              data-color="default"
              variant="tertiary"
              data-outline="true"
              className={[
                'mr-2 mt-2',
                match
                  ? 'border-primary-foreground text-primary-foreground'
                  : 'border-primary text-primary'
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <Chip.Label>
                {runningCount}/{totalCount}
              </Chip.Label>
            </Chip>
          </div>
        </Card.Content>
        <Card.Footer className="pt-1">
          <h3
            className={`text-md font-bold ${match ? 'text-primary-foreground' : 'text-foreground'}`}
          >
            多开端口
          </h3>
        </Card.Footer>
      </Card>
    </div>
  )
}

export default PortInstanceCard
