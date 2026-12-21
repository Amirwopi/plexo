import { app } from 'electron'
import { createRequire } from 'node:module'
import { join } from 'node:path'

export interface NativeEngineInfo {
  backend: string
  version: string
  dnsInterfacePinningSupported: boolean
  platforms: string[]
}

export interface NativeOperationState {
  operationId: string
  status: string
  completed: number
  total: number
  error?: string
}

export interface NativeHeaderPair {
  name: string
  value: string
}

export interface NativeBrowserCookie {
  name: string
  value: string
  domain: string
  hostOnly?: boolean
  path?: string
  secure?: boolean
}

export interface NativeBrowserContext {
  cookies?: NativeBrowserCookie[]
  referer?: string
  userAgent?: string
  name?: string
}

export interface NativeProxyConfig {
  kind?: 'http' | 'https' | 'socks4' | 'socks5'
  host: string
  port: number
  username?: string
  password?: string
}

export interface NativeNetworkConfig {
  id: string
  interface?: string
  localAddress?: string
  family?: 4 | 6
  proxy?: NativeProxyConfig
}

/** Manager-verified probe result; avoids a second request for single-use/presigned links. */
export interface NativeProbeResult {
  finalUrl: string
  supportsRanges: boolean
  totalBytes?: number
  suggestedFileName?: string
  contentType?: string
  etag?: string
  lastModified?: string
  status?: number
}

export interface NativeDownloadRequest {
  url: string
  requestedUrl?: string
  stagingPath: string
  destinationPath?: string
  interface?: string
  maxConnections?: number
  networks?: NativeNetworkConfig[]
  streamsPerNetwork?: number
  /** Upper bound for planned blocks; mirrors the manager's chunk grid so block snapshots align. */
  blockSizeBytes?: number
  /** Slow-connection refresh: wait for warmup, observe for slowForMs, then retry the block. */
  slowWarmupMs?: number
  slowForMs?: number
  /** Busy-server grace window; past it, 429/503 refusals exhaust the retry budget. */
  serverBusyForMs?: number
  /** Silence window before a failing network is marked unreachable and keeps one stream. */
  silentAfterMs?: number
  speedLimitBytesPerSec?: number
  browser?: NativeBrowserContext
  headers?: NativeHeaderPair[]
  connectTimeoutMs?: number
  stallTimeoutMs?: number
  maxRetries?: number
  retryBaseMs?: number
  maxRedirects?: number
  resume?: boolean
  verifiedRelink?: boolean
  expectedSha256?: string
  finalize?: boolean
  metadataPath?: string
  checkpointIntervalMs?: number
  probe?: NativeProbeResult
}

export interface NativeSegmentState {
  index: number
  rangeStart: number
  rangeEnd?: number
  bytesDownloaded: number
  status: string
  attempts: number
  interfaceId?: string
}

export interface NativeConnectionState {
  workerId: number
  networkId: string
  blockIndex?: number
  rangeStart?: number
  rangeEnd?: number
  bytesReceived: number
  status: string
}

export interface NativeNetworkState {
  id: string
  interface?: string
  bytesDownloaded: number
  retries: number
  connections: number
  status: string
  error?: string
}

export interface NativeDownloadSnapshot {
  operationId: string
  backend: string
  status: string
  received: number
  total?: number
  supportsRanges: boolean
  resumed: boolean
  blockSizeBytes: number
  totalBlocks: number
  activeConnections: number
  peakConnections: number
  retries: number
  speedBytesPerSec: number
  segments: NativeSegmentState[]
  connections: NativeConnectionState[]
  networks: NativeNetworkState[]
  error?: string
  errorCode?: string
  stagingPath?: string
  finalPath?: string
  sha256?: string
  dnsInterfacePinned: boolean
}

export interface NativeCore {
  initialize(): Promise<void>
  engineInfo(): NativeEngineInfo
  startNativeProbe(durationMs: number, updateIntervalMs: number): Promise<string>
  getNativeProbeState(operationId: string): Promise<NativeOperationState>
  cancelNativeProbe(operationId: string): Promise<void>
  startHttpDownload(request: NativeDownloadRequest): Promise<string>
  getHttpDownloadState(operationId: string): Promise<NativeOperationState>
  getHttpDownloadSnapshot(operationId: string): Promise<NativeDownloadSnapshot>
  pauseHttpDownload(operationId: string): Promise<void>
  resumeHttpDownload(operationId: string): Promise<string>
  cancelHttpDownload(operationId: string): Promise<void>
  updateHttpDownloadSpeedLimit(operationId: string, speedLimitBytesPerSec?: number): Promise<void>
  shutdown(): Promise<void>
}

export interface NativeLoadStatus {
  available: boolean
  platform: NodeJS.Platform
  arch: string
  binaryPath: string | null
  error: string | null
}

let nativeCore: NativeCore | null | undefined
let nativeLoadStatus: NativeLoadStatus = {
  available: false,
  platform: process.platform,
  arch: process.arch,
  binaryPath: null,
  error: null
}
let initializePromise: Promise<void> | null = null
let shutdownPromise: Promise<void> | null = null

function nativePlatform(): string | null {
  if (process.arch !== 'x64') return null
  if (process.platform === 'win32') return 'win'
  if (process.platform === 'linux') return 'linux'
  return null
}

function nativeBinaryPath(): string | null {
  const platform = nativePlatform()
  if (!platform) return null
  const fileName = `plexo_core_native-${platform}-${process.arch}.node`
  return app.isPackaged
    ? join(process.resourcesPath, 'native', fileName)
    : join(app.getAppPath(), 'resources', 'native', fileName)
}

/** Load the Node-API stable binary once; development can run without a native build. */
export function loadNativeCore(): NativeCore | null {
  if (nativeCore !== undefined) return nativeCore
  const binaryPath = nativeBinaryPath()
  if (!binaryPath) {
    nativeLoadStatus = {
      available: false,
      platform: process.platform,
      arch: process.arch,
      binaryPath: null,
      error: `Plexo native core supports Windows x64 and Linux x64 only (current: ${process.platform}-${process.arch})`
    }
    nativeCore = null
    return nativeCore
  }
  try {
    nativeCore = createRequire(__filename)(binaryPath) as NativeCore
    nativeLoadStatus = {
      available: true,
      platform: process.platform,
      arch: process.arch,
      binaryPath,
      error: null
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    nativeLoadStatus = {
      available: false,
      platform: process.platform,
      arch: process.arch,
      binaryPath,
      error: message
    }
    console.error(`[plexo] failed to load native core from ${binaryPath}: ${message}`)
    nativeCore = null
  }
  return nativeCore
}

export function nativeCoreStatus(): NativeLoadStatus {
  loadNativeCore()
  return { ...nativeLoadStatus }
}

export async function initializeNativeCore(): Promise<void> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable on this platform')
  }
  initializePromise ??= core.initialize()
  await initializePromise
}

export function shutdownNativeCore(): Promise<void> {
  const core = loadNativeCore()
  if (!core) return Promise.resolve()
  shutdownPromise ??= core.shutdown()
  return shutdownPromise
}

function assertOperationId(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new TypeError(`${name} must be a non-empty string of at most 128 characters`)
  }
  return value
}

function validateHeaders(headers: NativeHeaderPair[] | undefined): void {
  if (headers === undefined) return
  if (!Array.isArray(headers) || headers.length > 64) {
    throw new TypeError('headers must be an array of at most 64 name/value pairs')
  }
  for (const header of headers) {
    if (
      !header ||
      typeof header.name !== 'string' ||
      typeof header.value !== 'string' ||
      header.name.length === 0 ||
      header.name.length > 256 ||
      header.value.length > 16_384
    ) {
      throw new TypeError('each header must have a valid name and value')
    }
  }
}

export function validateNativeDownloadRequest(request: NativeDownloadRequest): void {
  if (!request || typeof request !== 'object') {
    throw new TypeError('download request must be an object')
  }
  if (typeof request.url !== 'string' || request.url.length === 0 || request.url.length > 16_384) {
    throw new TypeError('url must be a non-empty string of at most 16384 characters')
  }
  if (
    typeof request.stagingPath !== 'string' ||
    request.stagingPath.length === 0 ||
    request.stagingPath.length > 32_768
  ) {
    throw new TypeError('stagingPath must be a non-empty path')
  }
  if (request.destinationPath !== undefined) {
    if (
      typeof request.destinationPath !== 'string' ||
      request.destinationPath.length === 0 ||
      request.destinationPath.length > 32_768
    ) {
      throw new TypeError('destinationPath must be a non-empty path')
    }
  }
  if (request.finalize === true && request.destinationPath === undefined) {
    throw new TypeError('finalize requires destinationPath')
  }
  if (request.maxConnections !== undefined) {
    if (
      !Number.isInteger(request.maxConnections) ||
      request.maxConnections < 1 ||
      request.maxConnections > 64
    ) {
      throw new RangeError('maxConnections must be an integer from 1 through 64')
    }
  }
  if (request.streamsPerNetwork !== undefined) {
    if (
      !Number.isInteger(request.streamsPerNetwork) ||
      request.streamsPerNetwork < 1 ||
      request.streamsPerNetwork > 32
    ) {
      throw new RangeError('streamsPerNetwork must be an integer from 1 through 32')
    }
  }
  if (request.verifiedRelink !== undefined && typeof request.verifiedRelink !== 'boolean') {
    throw new TypeError('verifiedRelink must be a boolean')
  }
  if (request.blockSizeBytes !== undefined) {
    if (
      !Number.isInteger(request.blockSizeBytes) ||
      request.blockSizeBytes < 1 ||
      request.blockSizeBytes > 1_073_741_824
    ) {
      throw new RangeError('blockSizeBytes must be an integer from 1 byte through 1 GiB')
    }
  }
  for (const [name, value] of [
    ['slowWarmupMs', request.slowWarmupMs],
    ['slowForMs', request.slowForMs],
    ['serverBusyForMs', request.serverBusyForMs],
    ['silentAfterMs', request.silentAfterMs]
  ] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 600_000)) {
      throw new RangeError(`${name} must be an integer from 1 through 600000`)
    }
  }
  if (request.probe !== undefined) {
    const probe = request.probe
    if (
      !probe ||
      typeof probe !== 'object' ||
      typeof probe.finalUrl !== 'string' ||
      probe.finalUrl.length === 0 ||
      probe.finalUrl.length > 16_384 ||
      typeof probe.supportsRanges !== 'boolean' ||
      (probe.totalBytes !== undefined &&
        (!Number.isSafeInteger(probe.totalBytes) || probe.totalBytes < 0))
    ) {
      throw new TypeError('probe must describe a valid probed resource')
    }
  }
  if (request.speedLimitBytesPerSec !== undefined) {
    if (!Number.isFinite(request.speedLimitBytesPerSec) || request.speedLimitBytesPerSec <= 0) {
      throw new RangeError('speedLimitBytesPerSec must be a positive number')
    }
  }
  if (request.expectedSha256 !== undefined) {
    if (
      typeof request.expectedSha256 !== 'string' ||
      !/^[0-9a-fA-F]{64}$/.test(request.expectedSha256)
    ) {
      throw new TypeError('expectedSha256 must be 64 hexadecimal characters')
    }
  }
  if (request.networks !== undefined) {
    if (!Array.isArray(request.networks) || request.networks.length > 16) {
      throw new TypeError('networks must be an array of at most 16 entries')
    }
    const ids = new Set<string>()
    for (const network of request.networks) {
      if (!network || typeof network.id !== 'string' || network.id.length === 0) {
        throw new TypeError('each network needs a non-empty id')
      }
      if (ids.has(network.id)) throw new TypeError(`duplicate network id ${network.id}`)
      ids.add(network.id)
      if (network.family !== undefined && network.family !== 4 && network.family !== 6) {
        throw new RangeError('network family must be 4 or 6')
      }
      if (network.proxy !== undefined) {
        if (
          !network.proxy ||
          typeof network.proxy.host !== 'string' ||
          network.proxy.host.length === 0 ||
          !Number.isInteger(network.proxy.port) ||
          network.proxy.port < 1 ||
          network.proxy.port > 65_535
        ) {
          throw new TypeError('proxy configuration is invalid')
        }
      }
    }
  }
  validateHeaders(request.headers)
  if (request.browser !== undefined) {
    if (!request.browser || typeof request.browser !== 'object') {
      throw new TypeError('browser context must be an object')
    }
    if (request.browser.cookies !== undefined) {
      if (!Array.isArray(request.browser.cookies) || request.browser.cookies.length > 512) {
        throw new TypeError('browser cookies must be an array of at most 512 entries')
      }
    }
  }
}

export async function startNativeHttpDownload(request: NativeDownloadRequest): Promise<string> {
  validateNativeDownloadRequest(request)
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.startHttpDownload(request)
}

export async function getNativeHttpDownloadSnapshot(
  operationId: string
): Promise<NativeDownloadSnapshot> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.getHttpDownloadSnapshot(assertOperationId(operationId, 'operationId'))
}

export async function getNativeHttpDownloadState(
  operationId: string
): Promise<NativeOperationState> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.getHttpDownloadState(assertOperationId(operationId, 'operationId'))
}

export async function pauseNativeHttpDownload(operationId: string): Promise<void> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.pauseHttpDownload(assertOperationId(operationId, 'operationId'))
}

export async function resumeNativeHttpDownload(operationId: string): Promise<string> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.resumeHttpDownload(assertOperationId(operationId, 'operationId'))
}

export async function cancelNativeHttpDownload(operationId: string): Promise<void> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.cancelHttpDownload(assertOperationId(operationId, 'operationId'))
}

/** Changes the live speed limit (bytes/s; undefined removes the limit) of a native download. */
export async function updateNativeHttpDownloadSpeedLimit(
  operationId: string,
  speedLimitBytesPerSec?: number
): Promise<void> {
  if (
    speedLimitBytesPerSec !== undefined &&
    (!Number.isFinite(speedLimitBytesPerSec) || speedLimitBytesPerSec <= 0)
  ) {
    throw new RangeError('speedLimitBytesPerSec must be a positive finite number')
  }
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.updateHttpDownloadSpeedLimit(
    assertOperationId(operationId, 'operationId'),
    speedLimitBytesPerSec
  )
}

export async function nativeEngineInfo(): Promise<NativeEngineInfo> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.engineInfo()
}

export async function startNativeProbe(
  durationMs: number,
  updateIntervalMs: number
): Promise<string> {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new RangeError('durationMs must be positive')
  }
  if (!Number.isFinite(updateIntervalMs) || updateIntervalMs <= 0) {
    throw new RangeError('updateIntervalMs must be positive')
  }
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.startNativeProbe(Math.trunc(durationMs), Math.trunc(updateIntervalMs))
}

export async function getNativeProbeState(operationId: string): Promise<NativeOperationState> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.getNativeProbeState(assertOperationId(operationId, 'operationId'))
}

export async function cancelNativeProbe(operationId: string): Promise<void> {
  const core = loadNativeCore()
  if (!core) {
    throw new Error(nativeLoadStatus.error ?? 'Plexo native core is unavailable')
  }
  return core.cancelNativeProbe(assertOperationId(operationId, 'operationId'))
}
