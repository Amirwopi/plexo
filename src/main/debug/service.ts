import { app, type WebContents } from 'electron'
import { release } from 'node:os'
import { IpcChannels } from '../../shared/ipc-channels'
import type {
  DebugAppInfo,
  DebugDiagnostics,
  DebugDownloadNetworkSummary,
  DebugDownloadStats,
  DebugDownloadSummary,
  DebugEvent,
  DebugLogEntry,
  DebugLogInput,
  DebugLogLevel,
  DebugLogStats,
  DebugNativeStatus,
  DebugRendererLogInput,
  DebugSnapshot
} from '../../shared/debug'
import type {
  AppSettings,
  DownloadNetwork,
  DownloadUpdate,
  HttpBackendDiagnostics,
  ProxyProfileSummary
} from '../../shared/types'
import { nativeCoreStatus } from '../native/core'
import {
  DEBUG_LOG_LIMIT,
  DebugLogBuffer,
  normalizeDebugLevel,
  parseConsoleArgs,
  sanitizeDebugString,
  sanitizeDebugValue
} from './logBuffer'

/** Wired up by registerIpcHandlers once the download manager and networks exist. */
export interface DebugDiagnosticsProvider {
  httpDiagnostics(): Promise<HttpBackendDiagnostics>
  downloads(): Promise<DebugDownloadStats>
  proxyProfiles(): Promise<ProxyProfileSummary[]>
  /** Must already be window-safe (settingsForWindow); the service sanitizes it once more. */
  settings(): Promise<AppSettings>
}

const buffer = new DebugLogBuffer(DEBUG_LOG_LIMIT)

let installed = false
let provider: DebugDiagnosticsProvider | null = null
let sink: WebContents | null = null
let flushTimer: NodeJS.Timeout | null = null
let lastFlushedId = 0
let rendererLogWindowStart = 0
let rendererLogCount = 0
let diagnosticsInFlight: Promise<void> | null = null
let diagnosticsQueued = false
let refreshTimer: NodeJS.Timeout | null = null

const LOG_FLUSH_DELAY_MS = 50
const LOG_FLUSH_CHUNK = 400
const RENDERER_LOG_LIMIT_PER_SECOND = 300

function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error) return error.message
    return String(error)
  } catch {
    return 'Unknown error'
  }
}

function safeText(value: string, maxLength = 2000): string {
  return sanitizeDebugString(value, maxLength)
}

function safeNullableText(value: string | null, maxLength = 2000): string | null {
  return value === null ? null : safeText(value, maxLength)
}

// ---------------------------------------------------------------------------
// Log capture and live delivery
// ---------------------------------------------------------------------------

export function writeDebugLog(input: DebugLogInput): DebugLogEntry {
  const entry = buffer.add(input)
  scheduleLogFlush()
  return entry
}

function sendDebugEvent(event: DebugEvent): void {
  const target = sink
  if (!target || target.isDestroyed()) return
  try {
    target.send(IpcChannels.debugEvent, event)
  } catch {
    // The debug window went away mid-send; its next open takes a fresh snapshot.
  }
}

function scheduleLogFlush(): void {
  if (!sink || sink.isDestroyed() || flushTimer) return
  flushTimer = setTimeout(flushLogs, LOG_FLUSH_DELAY_MS)
}

function flushLogs(): void {
  flushTimer = null
  const target = sink
  if (!target || target.isDestroyed()) return
  const pending = buffer.after(lastFlushedId)
  if (pending.length === 0) return
  const chunk = pending.slice(0, LOG_FLUSH_CHUNK)
  const newest = chunk[chunk.length - 1]
  if (!newest) return
  lastFlushedId = newest.id
  sendDebugEvent({ type: 'logs', entries: chunk, stats: buffer.stats() })
  if (pending.length > chunk.length) scheduleLogFlush()
}

/** Starts/removes the live-event receiver (the debug window). A new sink starts from the current
 * id: the window's initial snapshot already holds everything before it. */
export function setDebugEventSink(target: WebContents | null): void {
  sink = target
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  lastFlushedId = buffer.lastId
}

export function getDebugLogStats(): DebugLogStats {
  return buffer.stats()
}

export function clearDebugLogs(): DebugLogStats {
  const stats = buffer.clear()
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  lastFlushedId = buffer.lastId
  sendDebugEvent({ type: 'logs-cleared', stats })
  return stats
}

/** Logs forwarded by a renderer's console/error hooks. Rate-limited so a renderer log loop can't
 * flood IPC; scope is namespaced so renderer logs are distinguishable from main ones. */
export function logRendererDebug(input: DebugRendererLogInput): void {
  if (!input || typeof input !== 'object') return
  const now = Date.now()
  if (now - rendererLogWindowStart >= 1000) {
    rendererLogWindowStart = now
    rendererLogCount = 0
  }
  if (rendererLogCount >= RENDERER_LOG_LIMIT_PER_SECOND) return
  rendererLogCount++

  const level = normalizeDebugLevel(input.level)
  const rawScope =
    typeof input.scope === 'string'
      ? input.scope
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9:_-]/g, '')
          .slice(0, 32)
      : ''
  const scope = rawScope ? `renderer:${rawScope}` : 'renderer'
  const rawMessage =
    typeof input.message === 'string' ? input.message.slice(0, 16_000) : String(input.message ?? '')
  writeDebugLog({
    level,
    scope,
    message: rawMessage,
    ...(input.data !== undefined ? { data: input.data } : {})
  })
}

/** Captures main-process console output, uncaught exceptions and unhandled rejections. */
export function installDebugLogging(): void {
  if (installed) return
  installed = true

  const consoleTarget = console as unknown as Record<DebugLogLevel, (...data: unknown[]) => void>
  const levels: readonly DebugLogLevel[] = ['debug', 'log', 'info', 'warn', 'error']
  for (const level of levels) {
    const original = consoleTarget[level].bind(console)
    consoleTarget[level] = (...args: unknown[]): void => {
      try {
        writeDebugLog(parseConsoleArgs(level, args))
      } catch {
        // Capturing a log must never break the call that produced it.
      }
      original(...args)
    }
  }

  // uncaughtExceptionMonitor observes without handling: Node/Electron keep their normal crash
  // behavior, and unhandled rejections (default mode: throw) show up here with origin
  // 'unhandledRejection'. Registering an 'unhandledRejection' listener instead would swallow them.
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    writeDebugLog({
      level: 'error',
      scope: origin === 'unhandledRejection' ? 'unhandled-rejection' : 'uncaught-exception',
      message: `${origin}: ${errorMessage(error)}`,
      data: { error, origin }
    })
  })

  app.on('child-process-gone', (_event, details) => {
    writeDebugLog({
      level: 'warn',
      scope: 'app',
      message: `Child process gone: ${details.type} (${details.reason})`,
      data: details
    })
  })
}

// ---------------------------------------------------------------------------
// Diagnostics snapshots
// ---------------------------------------------------------------------------

export function setDebugDiagnosticsProvider(next: DebugDiagnosticsProvider | null): void {
  provider = next
}

function debugAppInfo(): DebugAppInfo {
  return {
    name: app.getName() || 'Plexo',
    version: app.getVersion(),
    packaged: app.isPackaged,
    electron: process.versions.electron ?? 'unknown',
    chrome: process.versions.chrome ?? 'unknown',
    node: process.versions.node,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    osRelease: release()
  }
}

function debugNativeStatus(): DebugNativeStatus {
  const status = nativeCoreStatus()
  return {
    available: status.available,
    platform: status.platform,
    arch: status.arch,
    binaryPath: status.binaryPath === null ? null : safeText(status.binaryPath, 500),
    loadError: status.error === null ? null : safeText(status.error, 2000)
  }
}

function sanitizeHttpDiagnostics(diagnostics: HttpBackendDiagnostics): HttpBackendDiagnostics {
  return {
    selectedBackend: diagnostics.selectedBackend === 'rust' ? 'rust' : 'typescript',
    backendUsed:
      diagnostics.backendUsed === 'rust' || diagnostics.backendUsed === 'typescript'
        ? diagnostics.backendUsed
        : null,
    fallbackReason: safeNullableText(diagnostics.fallbackReason),
    nativeAvailable: Boolean(diagnostics.nativeAvailable),
    nativeVersion: safeNullableText(diagnostics.nativeVersion, 200),
    interfaceBinding:
      diagnostics.interfaceBinding === 'available' || diagnostics.interfaceBinding === 'unavailable'
        ? diagnostics.interfaceBinding
        : 'unknown',
    activeCount: Number.isFinite(diagnostics.activeCount) ? diagnostics.activeCount : 0,
    engineState: diagnostics.engineState,
    initializationError: safeNullableText(diagnostics.initializationError),
    lastBackendFailure: safeNullableText(diagnostics.lastBackendFailure),
    fallbackEnabled: Boolean(diagnostics.fallbackEnabled),
    lastNativeError: safeNullableText(diagnostics.lastNativeError)
  }
}

/** Window-safe copy of a proxy profile: an explicit whitelist, so no extra field can ride along. */
function sanitizeProxySummary(profile: ProxyProfileSummary): ProxyProfileSummary {
  return {
    id: safeText(profile.id, 128),
    ...(profile.name ? { name: safeText(profile.name, 120) } : {}),
    type:
      profile.type === 'https' || profile.type === 'socks4' || profile.type === 'socks5'
        ? profile.type
        : 'http',
    host: safeText(profile.host, 300),
    port: Number.isInteger(profile.port) ? profile.port : 0,
    ...(profile.username ? { username: safeText(profile.username, 300) } : {}),
    hasPassword: Boolean(profile.hasPassword),
    enabled: Boolean(profile.enabled),
    createdAt: Number.isFinite(profile.createdAt) ? profile.createdAt : 0,
    updatedAt: Number.isFinite(profile.updatedAt) ? profile.updatedAt : 0
  }
}

/** Reduces live DownloadUpdates to the summary the debug window shows; URLs are left out on
 * purpose (signed links carry credentials in their query strings). */
export function summarizeDownloads(updates: DownloadUpdate[], active: number): DebugDownloadStats {
  const stats: DebugDownloadStats = {
    active: Number.isFinite(active) ? active : 0,
    downloading: 0,
    queued: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    total: updates.length,
    items: []
  }
  for (const update of updates) {
    const state = update.state
    switch (state.status) {
      case 'downloading':
        stats.downloading++
        break
      case 'queued':
        stats.queued++
        break
      case 'paused':
        stats.paused++
        break
      case 'completed':
        stats.completed++
        break
      case 'error':
        stats.failed++
        break
      case 'cancelled':
        stats.cancelled++
        break
    }
    const stateNetworks: DownloadNetwork[] = state.networks
    const networks: DebugDownloadNetworkSummary[] = stateNetworks.map((network) => ({
      id: safeText(network.id, 200),
      label: safeText(network.label, 200),
      kind: network.kind,
      transfer: network.transfer,
      enabled: Boolean(network.enabled),
      status: network.status,
      bytesDownloaded: network.bytesDownloaded,
      speedBytesPerSec: network.speedBytesPerSec,
      retries: network.retries,
      ...(network.error ? { error: safeText(network.error, 1000) } : {})
    }))
    const item: DebugDownloadSummary = {
      id: safeText(state.id, 128),
      kind: state.kind,
      fileName: safeText(state.fileName, 500),
      status: state.status,
      totalBytes: state.totalBytes,
      bytesDownloaded: state.bytesDownloaded,
      speedBytesPerSec: state.speedBytesPerSec,
      startedAt: state.startedAt,
      ...(state.error ? { error: safeText(state.error, 1000) } : {}),
      networks
    }
    stats.items.push(item)
  }
  return stats
}

function emptyDownloadStats(): DebugDownloadStats {
  return {
    active: 0,
    downloading: 0,
    queued: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    total: 0,
    items: []
  }
}

/** Collects everything except logs. Each subsystem is settled separately so one failure leaves the
 * rest of the snapshot usable and shows up as a warning. */
export async function buildDebugDiagnostics(): Promise<DebugDiagnostics> {
  const current = provider
  const warnings: string[] = []
  const unavailable = (): Promise<never> =>
    Promise.reject(new Error('Diagnostics provider is not registered'))
  const task = <T>(run: (p: DebugDiagnosticsProvider) => Promise<T>): Promise<T> =>
    current ? run(current) : unavailable()

  const [httpResult, downloadsResult, proxiesResult, settingsResult] = await Promise.allSettled([
    task((p) => p.httpDiagnostics()),
    task((p) => p.downloads()),
    task((p) => p.proxyProfiles()),
    task((p) => p.settings())
  ])

  let http: HttpBackendDiagnostics | null = null
  if (httpResult.status === 'fulfilled') http = sanitizeHttpDiagnostics(httpResult.value)
  else
    warnings.push(`HTTP diagnostics unavailable: ${safeText(errorMessage(httpResult.reason), 500)}`)

  let downloads: DebugDownloadStats
  if (downloadsResult.status === 'fulfilled') downloads = downloadsResult.value
  else {
    warnings.push(`Downloads unavailable: ${safeText(errorMessage(downloadsResult.reason), 500)}`)
    downloads = emptyDownloadStats()
  }

  let proxies: ProxyProfileSummary[] = []
  if (proxiesResult.status === 'fulfilled') {
    proxies = proxiesResult.value.map(sanitizeProxySummary)
  } else {
    warnings.push(
      `Proxy profiles unavailable: ${safeText(errorMessage(proxiesResult.reason), 500)}`
    )
  }

  let settings: AppSettings | null = null
  if (settingsResult.status === 'fulfilled') {
    const sanitized = sanitizeDebugValue(settingsResult.value)
    if (sanitized !== null && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
      settings = sanitized as unknown as AppSettings
    } else {
      warnings.push('Settings unavailable: unexpected settings shape')
    }
  } else {
    warnings.push(`Settings unavailable: ${safeText(errorMessage(settingsResult.reason), 500)}`)
  }

  return {
    generatedAt: Date.now(),
    app: debugAppInfo(),
    http,
    native: debugNativeStatus(),
    downloads,
    proxies,
    settings,
    warnings
  }
}

export async function buildDebugSnapshot(): Promise<DebugSnapshot> {
  // Logs first, synchronously: anything logged while the async diagnostics run gets flushed live
  // with an id newer than anything in `logs`, so the debug window can merge by id without gaps.
  const logs = buffer.snapshot()
  const logStats = buffer.stats()
  const diagnostics = await buildDebugDiagnostics()
  return { ...diagnostics, logs, logStats }
}

/** Pushes a fresh diagnostics snapshot to the debug window (coalesced; one build in flight). */
export function refreshDebugDiagnostics(): Promise<void> {
  const target = sink
  if (!target || target.isDestroyed()) return Promise.resolve()
  if (diagnosticsInFlight) {
    diagnosticsQueued = true
    return diagnosticsInFlight
  }
  diagnosticsInFlight = (async (): Promise<void> => {
    try {
      const diagnostics = await buildDebugDiagnostics()
      sendDebugEvent({ type: 'diagnostics', diagnostics })
    } catch (error) {
      writeDebugLog({
        level: 'warn',
        scope: 'debug',
        message: 'Failed to collect debug diagnostics',
        data: { error }
      })
    } finally {
      diagnosticsInFlight = null
      if (diagnosticsQueued) {
        diagnosticsQueued = false
        void refreshDebugDiagnostics()
      }
    }
  })()
  return diagnosticsInFlight
}

/** Debounced refresh for state changes worth reflecting immediately (settings, proxy profiles). */
export function requestDebugDiagnosticsRefresh(): void {
  if (!sink || sink.isDestroyed() || refreshTimer) return
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    void refreshDebugDiagnostics()
  }, 250)
}
