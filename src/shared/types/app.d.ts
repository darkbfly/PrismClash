interface AppVersion {
  version: string
  tag?: string
  changelog: string
}

type AppUpdateChannel = 'stable' | 'rolling'
type AppNotificationMode = 'system' | 'toast'
type AppNotificationVariant = 'default' | 'accent' | 'success' | 'warning' | 'danger'

interface AppNotificationPayload {
  title: string
  body?: string
  persistent?: boolean
  url?: string
  variant?: AppNotificationVariant
}

interface ISysProxyConfig {
  enable: boolean
  host?: string
  mode?: SysProxyMode
  bypass?: string[]
  pacScript?: string
  settingMode?: 'exec' | 'service'
  guard?: boolean
  guardNotify?: boolean
}

interface IHost {
  domain: string
  value: string | string[]
}

interface AppConfig {
  webhook?: WebhookConfig
  updateChannel: AppUpdateChannel
  notificationMode?: AppNotificationMode
  showUpdateButtonAfterNotification?: boolean
  core: 'mihomo' | 'mihomo-alpha' | 'system'
  systemCorePath?: string
  corePermissionMode?: 'elevated' | 'service'
  serviceRunMode?: 'auto' | 'sandbox' | 'direct'
  serviceCpuAffinity?: number[]
  serviceAuthKey?: string
  disableLoopbackDetector: boolean
  disableEmbedCA: boolean
  disableSystemCA: boolean
  disableNftables: boolean
  safePaths: string[]
  proxyDisplayOrder: 'default' | 'delay' | 'name'
  proxyDisplayLayout: 'hidden' | 'single' | 'double'
  groupDisplayLayout: 'hidden' | 'single' | 'double'
  showGroupSelectedProxy: boolean
  showProxyDetailTooltip: boolean
  profileDisplayDate?: 'expire' | 'update'
  envType?: ('bash' | 'fish' | 'cmd' | 'powershell' | 'nushell')[]
  proxyCols: 'auto' | '1' | '2' | '3' | '4'
  connectionDirection: 'asc' | 'desc'
  connectionOrderBy: 'time' | 'upload' | 'download' | 'uploadSpeed' | 'downloadSpeed' | 'process'
  connectionGroupByProcess?: boolean
  connectionGroupSort?: 'name' | 'count' | 'upload' | 'download' | 'uploadSpeed' | 'downloadSpeed'
  connectionGroupDirection?: 'asc' | 'desc'
  connectionInterval?: number
  spinFloatingIcon?: boolean
  disableTray?: boolean
  showFloatingWindow?: boolean
  connectionCardStatus?: CardStatus
  dnsCardStatus?: CardStatus
  logCardStatus?: CardStatus
  pauseSSID?: string[]
  mihomoCoreCardStatus?: CardStatus
  overrideCardStatus?: CardStatus
  profileCardStatus?: CardStatus
  proxyCardStatus?: CardStatus
  resourceCardStatus?: CardStatus
  ruleCardStatus?: CardStatus
  sniffCardStatus?: CardStatus
  substoreCardStatus?: CardStatus
  sysproxyCardStatus?: CardStatus
  tunCardStatus?: CardStatus
  gatewayCardStatus?: CardStatus
  portInstanceCardStatus?: CardStatus
  processDivertCardStatus?: CardStatus
  portInstances?: PortInstanceConfig[]
  processDivert?: ProcessDivertConfig
  githubToken?: string
  gistSyncEnabled?: boolean
  gistEncrypted?: boolean
  gistAgeRecipient?: string
  gistAgeIdentity?: string
  useSubStore: boolean
  subStoreHost?: string
  subStoreBackendSyncCron?: string
  subStoreBackendDownloadCron?: string
  subStoreBackendUploadCron?: string
  autoLightweight?: boolean
  autoLightweightDelay?: number
  autoLightweightMode?: 'core' | 'tray'
  coreStartupMode?: 'post-up' | 'log'
  useCustomSubStore?: boolean
  useProxyInSubStore?: boolean
  mihomoCpuPriority?: Priority
  customSubStoreUrl?: string
  diffWorkDir?: boolean
  autoSetDNSMode?: 'none' | 'exec' | 'service'
  originDNS?: string
  useWindowFrame: boolean
  enableWindowDrag: boolean
  proxyInTray: boolean
  trayProxyDelayLayout?: 'same-line' | 'new-line'
  siderOrder: string[]
  siderWidth: number
  appTheme: AppTheme
  customTheme?: string
  autoCheckUpdate: boolean
  silentStart: boolean
  autoCloseConnection: boolean
  closeMode: 'all' | 'group'
  sysProxy: ISysProxyConfig
  saveLogs?: boolean
  maxLogDays: number
  maxLogFileSizeMB?: number
  maxLogEntries?: number
  realtimeLogLevel?: LogLevel
  userAgent?: string
  delayTestConcurrency?: number
  delayTestUseGroupApi?: boolean
  delayTestUrl?: string
  delayTestUrlScope?: 'group' | 'global'
  delayTestTimeout?: number
  encryptedPassword?: number[]
  rememberProxyGroupOpenState?: boolean
  controlDns?: boolean
  controlSniff?: boolean
  useDockIcon?: boolean
  showTraffic?: boolean
  customTrayIcon?: string
  useCustomTrayMenu?: boolean
  webdavUrl?: string
  webdavDir?: string
  webdavUsername?: string
  webdavPassword?: string
  hosts: IHost[]
  showWindowShortcut?: string
  showFloatingWindowShortcut?: string
  triggerSysProxyShortcut?: string
  triggerTunShortcut?: string
  ruleModeShortcut?: string
  globalModeShortcut?: string
  directModeShortcut?: string
  restartAppShortcut?: string
  quitWithoutCoreShortcut?: string
  onlyActiveDevice?: boolean
  networkDetection?: boolean
  networkDetectionBypass?: string[]
  networkDetectionInterval?: number
  displayIcon?: boolean
  displayAppName?: boolean
  disableGPU: boolean
  disableAnimation?: boolean
}

interface ProfileConfig {
  current?: string
  items: ProfileItem[]
}

interface ProfileItem {
  id: string
  type: 'remote' | 'local'
  name: string
  url?: string // remote
  fingerprint?: string // remote
  ua?: string // remote
  file?: string // local
  verify?: boolean // remote
  interval?: number
  home?: string
  updated?: number
  override?: string[]
  useProxy?: boolean
  ageRecipient?: string
  ageIdentity?: string
  extra?: SubscriptionUserInfo
  substore?: boolean
  locked?: boolean
  autoUpdate?: boolean
}

interface SubscriptionUserInfo {
  upload: number
  download: number
  total: number
  expire: number
}

interface OverrideConfig {
  items: OverrideItem[]
}

interface OverrideItem {
  id: string
  type: 'remote' | 'local'
  ext: 'js' | 'yaml'
  name: string
  updated: number
  global?: boolean
  url?: string
  file?: string
  fingerprint?: string
}

interface SubStoreSub {
  name: string
  displayName?: string
  icon?: string
  tag?: string[]
}

interface PortInstanceConfig {
  id: string
  name: string
  enabled: boolean
  port: number
  listen?: string
  profileId: string
  overrideIds?: string[]
  useProfileOverrides?: boolean
  defaultGroup?: string
  defaultProxy?: string
}

interface ProfileProxyGroupOption {
  name: string
  type: string
  proxies: string[]
}

interface ProfileProxyOptions {
  groups: ProfileProxyGroupOption[]
  proxies: { name: string; type: string }[]
}

type InstanceRuntimeState = 'stopped' | 'starting' | 'running' | 'error'

interface PortInstanceRuntime {
  id: string
  status: InstanceRuntimeState
  pid?: number
  port: number
  listen: string
  up?: number
  down?: number
  memoryBytes?: number
  cpuPercent?: number
  error?: string
}

type ProcessDivertMatchType = 'path' | 'name'
type ProcessDivertAction = 'proxy' | 'direct' | 'reject'
type ProcessDivertProtocol = 'all' | 'tcp' | 'udp'

interface ProcessDivertRule {
  id: string
  enabled: boolean
  name?: string
  matchType: ProcessDivertMatchType
  pattern: string
  includeChildren: boolean
  protocol?: ProcessDivertProtocol
  action: ProcessDivertAction
  targetPort?: number
  targetHosts?: string
  targetPorts?: string
  showSpeedChart?: boolean
  showTotalTraffic?: boolean
  showConnCount?: boolean
  showActivePids?: boolean
  showRecentTargets?: boolean
  showResourceUsage?: boolean
}

interface ProcessDivertConfig {
  enabled: boolean
  bypassPrivateNetwork: boolean
  dnsProxyEnabled?: boolean
  dnsUpstreams?: string[]
  rules: ProcessDivertRule[]
}

interface ProcessDivertRuleStat {
  uploadBytes: number
  downloadBytes: number
  uploadSpeed: number
  downloadSpeed: number
  activeTcpConns?: number
  activeUdpSessions?: number
  activePids?: number
  matchedPids?: number[]
  matchedPidCount?: number
  memoryBytes?: number
  cpuPercent?: number
  recentTargets?: string[]
}

interface ProcessDivertStatus {
  running: boolean
  available: boolean
  isAdmin: boolean
  driverLoaded: boolean
  sidecarPid?: number
  memoryBytes?: number
  cpuPercent?: number
  tcpRelayPort?: number
  tcpRelayPort6?: number
  matchedPackets?: number
  activeUdpSessions?: number
  ruleStats?: Record<string, ProcessDivertRuleStat>
  error?: string
}

type NativeComponentId = 'divert' | 'service' | 'run'

interface NativeComponentUpdateInfo {
  component: NativeComponentId
  label: string
  supported: boolean
  currentSource: 'bundled' | 'updated'
  currentPath: string
  currentVersion: string
  currentSha256?: string
  latestVersion?: string
  latestSha256?: string
  latestSize?: number
  publishedAt?: string
  hasUpdate: boolean
}

interface NativeUpdateSummary {
  checkedAt?: string
  items: NativeComponentUpdateInfo[]
}
