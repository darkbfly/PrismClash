import { Toast } from '@heroui/react'
import { useEffect, useState } from 'react'
import ErrorDetailDrawer from './error-detail-drawer'
import {
  dismissToastNotification,
  setErrorDetailHandler,
  showToastNotification,
  type AppNotificationDetail
} from '@renderer/utils/notification'

const maxVisibleAppNotifications = 10

const AppNotificationProvider: React.FC = () => {
  const [errorDetail, setErrorDetail] = useState<AppNotificationDetail | null>(null)

  useEffect(() => {
    setErrorDetailHandler(setErrorDetail)
    const handleNotification = (
      _event: Electron.IpcRendererEvent,
      payload: Parameters<typeof showToastNotification>[0]
    ): void => {
      showToastNotification(payload)
    }
    const handleNotificationDismiss = (_event: Electron.IpcRendererEvent, id: string): void => {
      dismissToastNotification(id)
    }

    const offNotification = window.electron.ipcRenderer.on('app-notification', handleNotification)
    const offDismiss = window.electron.ipcRenderer.on(
      'app-notification-dismiss',
      handleNotificationDismiss
    )
    window.electron.ipcRenderer.send('app-notification-ready')
    return (): void => {
      setErrorDetailHandler(null)
      offNotification()
      offDismiss()
    }
  }, [])

  return (
    <>
      <Toast.Provider
        className="app-nodrag top-14 right-4"
        maxVisibleToasts={maxVisibleAppNotifications}
        placement="top end"
      />
      <ErrorDetailDrawer
        title={errorDetail?.title ?? ''}
        body={errorDetail?.body ?? ''}
        isOpen={errorDetail !== null}
        onOpenChange={(open) => {
          if (!open) setErrorDetail(null)
        }}
      />
    </>
  )
}

export default AppNotificationProvider
