import type {
  AppSettings,
  DownloadStatus,
  HttpBackendDiagnostics,
  NetworkInterfaceKind,
  NetworkStatus,
  ProxyProfileSummary
} from './types'

/** Severity of a structured debug log entry. `log` keeps console.log distinct from console.info. */
export type DebugLogLevel = 'debug' | 'log' | 'info' | 'warn' | 'error'

/** JSON-safe value: debug data is sanitized (and secrets redacted) before it is stored or sent. */
export type DebugJsonValue =
  string | number | boolean | null | DebugJsonValue[] | { [key: string]: DebugJsonValue }

/** What a caller hands to the main-process debug buffer. The buffer redacts and bounds it. */
export interface DebugLogInput {
  level: DebugLogLevel
  scope?: string
  message: string
  data?: unknown
  /** A download or other operation id, so logs can be correlated with what they describe. */
  operationId?: string
  timestamp?: number
}

/** One entry as stored in the ring buffer and sent to the debug window. */
export interface DebugLogEntry {
  /** Monotonic id; never reused, not even after clearing. */
  id: number
  /** Epoch milliseconds. */
  timestamp: number
  level: DebugLogLevel
  scope: string
  message: string
  data?: DebugJsonValue
  operationId?: string
}

export interface DebugLogStats {
  /** Maximum entries kept in the ring buffer. */
  limit: number
  /** Entries currently in the buffer. */
  size: number
  /** Entries accepted since the main process started. */
  totalLogged: number
  /** Entries evicted because the buffer was full. */
  droppedCount: number
  /** The id the next accepted entry will receive. */
  nextId: number
  /** Incremented by every clear, so a snapshot and live events can be ordered across clears. */
  generation: number
}

/** A log forwarded from a renderer (console capture or window error handlers). */
export interface DebugRendererLogInput {
  level: DebugLogLevel
  scope?: string
  message: string
  data?: unknown
}

export interface DebugAppInfo {
  name: string
  version: string
  packaged: boolean
  electron: string
  chrome: string
  node: string
  v8: string
  platform: string
  arch: string
  osRelease: string
}

export interface DebugNativeStatus {
  available: boolean
  platform: string
  arch: string
  binaryPath: string | null
  loadError: string | null
}

export interface DebugDownloadNetworkSummary {
  id: string
  label: string
  kind: NetworkInterfaceKind
  transfer: 'http' | 'torrent' | 'telegram'
  enabled: boolean
  status: NetworkStatus
  bytesDownloaded: number
  speedBytesPerSec: number
  retries: number
  error?: string
}

export interface DebugDownloadSummary {
  id: string
  kind: 'http' | 'torrent' | 'telegram' | 'nzb'
  fileName: string
  status: DownloadStatus
  totalBytes: number
  bytesDownloaded: number
  speedBytesPerSec: number
  startedAt: number
  error?: string
  networks: DebugDownloadNetworkSummary[]
}

export interface DebugDownloadStats {
  /** Downloading plus queued — the same count the main window's close-to-tray check uses. */
  active: number
  downloading: number
  queued: number
  paused: number
  completed: number
  failed: number
  cancelled: number
  total: number
  items: DebugDownloadSummary[]
}

/** Everything in a snapshot except the log ring itself; cheap enough to push live. */
export interface DebugDiagnostics {
  generatedAt: number
  app: DebugAppInfo
  http: HttpBackendDiagnostics | null
  native: DebugNativeStatus
  downloads: DebugDownloadStats
  /** Renderer-safe proxy summaries: never passwords or sealed secrets. */
  proxies: ProxyProfileSummary[]
  /** Window-safe settings with every password stripped; null when reading them failed. */
  settings: AppSettings | null
  /** Subsystems that could not be read when this snapshot was built. */
  warnings: string[]
}

export interface DebugSnapshot extends DebugDiagnostics {
  logs: DebugLogEntry[]
  logStats: DebugLogStats
}

/** Main -> debug window push events, all on IpcChannels.debugEvent. */
export type DebugEvent =
  | { type: 'logs'; entries: DebugLogEntry[]; stats: DebugLogStats }
  | { type: 'logs-cleared'; stats: DebugLogStats }
  | { type: 'diagnostics'; diagnostics: DebugDiagnostics }

export interface DebugExportResult {
  saved: boolean
  filePath?: string
}
