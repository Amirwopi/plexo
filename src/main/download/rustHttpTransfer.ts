import { unlink } from 'node:fs/promises'
import type { HttpStreamState, StartHttpDownloadRequest } from '../../shared/types'
import {
  cancelNativeHttpDownload as cancelNativeHttpDownloadDefault,
  getNativeHttpDownloadSnapshot as getNativeHttpDownloadSnapshotDefault,
  initializeNativeCore as initializeNativeCoreDefault,
  pauseNativeHttpDownload as pauseNativeHttpDownloadDefault,
  startNativeHttpDownload as startNativeHttpDownloadDefault,
  type NativeDownloadRequest,
  type NativeDownloadSnapshot,
  type NativeHeaderPair,
  type NativeNetworkConfig,
  type NativeProxyConfig
} from '../native/core'
import { requestHeaders } from './browserContext'
import { Meter, type HttpTransferTarget, type Transfer, type TransferHost } from './transfer'

const POLL_INTERVAL_MS = 50
const MAX_STREAMS = 64

/** Narrow native boundary. Production uses the N-API wrapper; tests inject deferred operations. */
export interface RustHttpNativeApi {
  initialize(): Promise<void>
  start(request: NativeDownloadRequest): Promise<string>
  snapshot(id: string): Promise<NativeDownloadSnapshot>
  pause(id: string): Promise<void>
  cancel(id: string): Promise<void>
}

const nativeApi: RustHttpNativeApi = {
  initialize: initializeNativeCoreDefault,
  start: startNativeHttpDownloadDefault,
  snapshot: getNativeHttpDownloadSnapshotDefault,
  pause: pauseNativeHttpDownloadDefault,
  cancel: cancelNativeHttpDownloadDefault
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeFromMessage(message: string): string | undefined {
  const match = /\b(ERR_[A-Z0-9_]+):/.exec(message)
  return match?.[1]
}

function discardForError(code: string | undefined): boolean {
  return (
    code === 'ERR_REMOTE_CHANGED' ||
    code === 'ERR_HASH_MISMATCH' ||
    code === 'ERR_INVALID_RANGE' ||
    code === 'ERR_LENGTH_MISMATCH'
  )
}

function metadataPathFor(stagingPath: string): string {
  // Match plexo-storage::default_metadata_path: this file is shared by Rust resume/cancel cleanup.
  return `${stagingPath}.meta.json`
}

/**
 * Adapter that lets the existing DownloadManager drive the native Rust HTTP engine through the
 * same Transfer contract as HttpTransfer. The manager keeps ownership of queueing, persistence,
 * history, destination publication and UI updates; this class only mirrors native state into the
 * manager's runtime and forwards lifecycle commands.
 */
export class RustHttpTransfer implements Transfer {
  private nativeId: string | null = null
  private worker: Promise<void> | null = null
  private active = false
  private aborted = false
  private stopReason: 'pause' | 'cancel' | null = null
  private stopPromise: Promise<void> | null = null
  private stopPromiseReason: 'pause' | 'cancel' | null = null
  private metadataCleanup: Promise<void> | null = null
  private lastSnapshot: NativeDownloadSnapshot | null = null
  private lastError: string | null = null
  private launchedNetworkIds: string[] = []
  private connectionBytes = new Map<number, number>()
  private networkBytes = new Map<string, number>()
  private streams = new Map<number, HttpStreamState>()

  constructor(
    private readonly runtime: HttpTransferTarget,
    private readonly host: TransferHost,
    private readonly unsupportedReason?: string,
    private readonly onFallback?: (reason: string) => boolean,
    private readonly api: RustHttpNativeApi = nativeApi
  ) {}

  /** Diagnostics for the last native failure (exposed by DownloadManager diagnostics). */
  get lastNativeError(): string | null {
    return this.lastError
  }

  get backend(): 'rust' {
    return 'rust'
  }

  reconcile(): void {
    const { state } = this.runtime
    if (state.status !== 'downloading' || this.runtime.stop.signal.aborted) return
    if (this.unsupportedReason) {
      this.failOrFallback(this.unsupportedReason)
      return
    }
    if (this.active) {
      const desired = this.desiredNetworks()
        .map((network) => network.id)
        .sort()
        .join(',')
      if (desired !== this.launchedNetworkIds.join(',')) {
        this.host.failDownload(
          'Network selection changed while the Rust download is running. Pause and resume to apply it.',
          false
        )
      }
      return
    }
    if (this.aborted || this.nativeId) return
    this.startNative()
  }

  tick(now: number): void {
    void now
    // Native snapshots are polled by the worker and mirrored into runtime.state; manager's
    // updateSpeeds/updateTimeLeft handle derived display values.
  }

  running(): Iterable<Promise<void>> {
    return this.worker ? [this.worker] : []
  }

  abort(reason: 'pause' | 'cancel' = 'cancel'): void {
    this.aborted = true
    // Cancel is stronger than pause. A second lifecycle request while startup is pending updates
    // the intent without starting another native stop command.
    if (reason === 'cancel' || this.stopReason === null) this.stopReason = reason
    if (!this.nativeId) return
    const status = this.lastSnapshot?.status
    if (status === 'completed' || status === 'cancelled') {
      if (reason === 'cancel') void this.cleanupMetadata()
      return
    }
    // DownloadManager cancellation first pauses to stop writes, then escalates to cancel before
    // deleting staging. A completed pause command must not suppress this second native command.
    void this.stopNativeForState().catch((error: unknown) => {
      this.lastError = errorMessage(error)
      if (this.runtime.state.status === 'downloading') {
        this.host.failDownload(
          `Rust HTTP backend could not stop safely: ${this.lastError}`,
          false,
          error
        )
      }
    })
  }

  reset(): void {
    if (this.active) return
    this.nativeId = null
    this.worker = null
    this.stopPromise = null
    this.stopPromiseReason = null
    this.metadataCleanup = null
    this.aborted = false
    this.stopReason = null
    this.lastSnapshot = null
    this.launchedNetworkIds = []
    this.connectionBytes.clear()
    this.networkBytes.clear()
    this.streams.clear()
    this.runtime.state.streams = []
  }

  wake(pick: (networkId: string) => boolean, reconnect: (networkId: string) => boolean): void {
    void pick
    void reconnect
    // The native engine owns connection retry/backoff and reconnect decisions.
  }

  systemResumed(now: number): void {
    void now
    // Native timeouts and backoff run on monotonic timers; nothing to reset here.
  }

  resetAcceptedVersion(): void {
    // A forced relink starts a new native request on resume; metadata revalidation handles it.
  }

  private desiredNetworks(): HttpTransferTarget['state']['networks'] {
    return this.runtime.state.networks.filter(
      (network) => network.enabled && (network.status === 'on' || network.status === 'unreachable')
    )
  }

  private proxyFor(networkId: string): NativeProxyConfig | undefined {
    const proxy = this.host.getProxyForInterface?.(networkId)
    if (!proxy || !proxy.enabled) return undefined
    return {
      kind: proxy.type,
      host: proxy.host,
      port: proxy.port,
      username: proxy.username,
      password: proxy.password
    }
  }

  private buildRequest(): NativeDownloadRequest {
    const { requestPayload, state, file } = this.runtime
    const networks = this.desiredNetworks()
    if (networks.length === 0) {
      throw new Error('ERR_NO_COMPATIBLE_ROUTE: no enabled network is available for this download')
    }
    const nativeNetworks: NativeNetworkConfig[] = networks.map((network) => {
      const matches = this.host.networks.current?.filter((item) => item.id === network.id) ?? []
      const iface = matches.length === 1 ? matches[0] : undefined
      if (!iface || !iface.device.trim()) {
        throw new Error(
          `ERR_SELECTED_INTERFACE_UNRESOLVED: selected network ${network.id} is no longer available`
        )
      }
      return {
        id: network.id,
        // Network ids are app identities (and can be aliases such as usb:<serial>); Rust needs
        // the operating-system device name used by its socket-binding implementation.
        interface: iface.device,
        proxy: this.proxyFor(network.id)
      }
    })
    const url = new URL(requestPayload.url)
    const headers: NativeHeaderPair[] = Object.entries(
      requestPayload.browser
        ? Object.fromEntries(
            Object.entries(requestHeaders(url, requestPayload.browser)).filter(
              ([name]) => name.toLowerCase() === 'user-agent' || name.toLowerCase() === 'referer'
            )
          )
        : requestHeaders(url)
    )
      .filter(([name]) => name.toLowerCase() !== 'authorization')
      .map(([name, value]) => ({ name, value }))
    const browser = requestPayload.browser
      ? {
          cookies: requestPayload.browser.cookies.map((cookie) => ({
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            hostOnly: cookie.hostOnly,
            path: cookie.path,
            secure: cookie.secure
          })),
          referer: requestPayload.browser.referer,
          userAgent: requestPayload.browser.userAgent,
          name: requestPayload.browser.name
        }
      : undefined
    const requestedStreams = requestPayload.streamsPerNetwork
    const maxConnections = Math.min(
      16,
      Math.max(1, (requestedStreams ?? 4) * Math.max(1, networks.length))
    )
    const stagingPath = file.path
    const request: NativeDownloadRequest = {
      url: requestPayload.url,
      requestedUrl: requestPayload.requestedUrl,
      stagingPath,
      interface: networks[0]?.id,
      maxConnections,
      streamsPerNetwork: requestedStreams,
      networks: nativeNetworks,
      browser,
      headers,
      resume: true,
      finalize: false,
      metadataPath: metadataPathFor(stagingPath),
      connectTimeoutMs: 15_000,
      stallTimeoutMs: 30_000,
      maxRetries: 5,
      retryBaseMs: 250,
      maxRedirects: 10,
      checkpointIntervalMs: 1_000
    }
    // Prefer the engine's own browser/auth handling for URL userinfo and cookies; requestHeaders
    // still supplies the UA and any browser referer. Keep custom headers explicit.
    if (!requestPayload.browser && url.username === '' && url.password === '') {
      request.headers = headers
    }
    this.launchedNetworkIds = nativeNetworks.map((network) => network.id).sort()
    void state
    return request
  }

  private isUnsafeFallbackError(message: string): boolean {
    const code = errorCodeFromMessage(message)
    return (
      code === 'ERR_INTERFACE_BINDING_UNAVAILABLE' ||
      code === 'ERR_INTERFACE_GONE' ||
      code === 'ERR_INVALID_INTERFACE' ||
      code === 'ERR_NO_COMPATIBLE_ROUTE' ||
      code === 'ERR_DNS_RESOLUTION_FAILED' ||
      code === 'ERR_PROXY_ROUTE_FAILED' ||
      code === 'ERR_SELECTED_INTERFACE_UNRESOLVED'
    )
  }

  private failOrFallback(reason: string): void {
    this.lastError = reason
    // Routing failures must remain failures. Never let a backend fallback quietly choose a
    // different route, even when the TypeScript implementation might happen to use one.
    if (!this.unsupportedReason && !this.isUnsafeFallbackError(reason) && this.onFallback?.(reason))
      return
    this.host.failDownload(`Rust HTTP backend is unavailable: ${reason}`, false)
  }

  private startNative(): void {
    this.aborted = false
    this.active = true
    const run = async (): Promise<void> => {
      try {
        if (this.unsupportedReason) {
          this.failOrFallback(this.unsupportedReason)
          return
        }
        await this.api.initialize()
        // If a stop arrived before initialization completed, don't create an operation at all.
        if (this.aborted) return
        const request = this.buildRequest()
        const id = await this.api.start(request)
        this.nativeId = id
        // startHttpDownload can itself be pending when pause/cancel is requested. Preserve that
        // request and apply it before the first normal progress poll.
        if (this.aborted) {
          await this.stopNativeForState()
          await this.poll(id)
          return
        }
        await this.poll(id)
      } catch (error) {
        this.lastError = errorMessage(error)
        if (
          !this.aborted &&
          // Once an operation id exists, the native engine may still own sockets or writes even
          // when snapshot polling fails. Do not start a second transfer against the same staging file.
          this.nativeId === null &&
          !this.isUnsafeFallbackError(this.lastError) &&
          this.onFallback?.(this.lastError)
        ) {
          this.active = false
          return
        }
        if (!this.aborted) this.host.failDownload(this.lastError, false, error)
      } finally {
        this.active = false
      }
    }
    this.worker = run()
  }

  private async stopNativeForState(): Promise<void> {
    const id = this.nativeId
    if (!id) return
    const reason = this.stopReason ?? (this.runtime.state.status === 'paused' ? 'pause' : 'cancel')
    if (this.stopPromise) {
      try {
        await this.stopPromise
      } catch {
        if (reason !== 'cancel' || this.stopPromiseReason !== 'pause') throw this.lastError
        this.stopPromise = null
        this.stopPromiseReason = null
      }
      // A cancellation can supersede an in-flight pause; serialize the stronger command after it.
      if (
        reason === 'cancel' &&
        this.stopPromiseReason === 'pause' &&
        this.lastSnapshot?.status !== 'cancelled'
      ) {
        this.stopPromise = null
        this.stopPromiseReason = null
        return this.stopNativeForState()
      }
      return
    }
    if (this.lastSnapshot?.status === 'completed' || this.lastSnapshot?.status === 'cancelled') {
      if (reason === 'cancel') await this.cleanupMetadata()
      return
    }
    if (this.lastSnapshot?.status === 'paused' && reason === 'pause') return
    this.stopPromiseReason = reason
    const stop = reason === 'pause' ? this.api.pause(id) : this.api.cancel(id)
    this.stopPromise = stop
      .then(async () => {
        if (reason === 'cancel') await this.cleanupMetadata()
      })
      .catch((error: unknown) => {
        this.lastError = errorMessage(error)
        this.stopPromise = null
        this.stopPromiseReason = null
        throw error
      })
    await this.stopPromise
  }

  private async cleanupMetadata(): Promise<void> {
    this.metadataCleanup ??= unlink(metadataPathFor(this.runtime.file.path)).then(
      () => undefined,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') this.metadataCleanup = null
      }
    )
    await this.metadataCleanup
  }

  private async poll(id: string): Promise<void> {
    while (true) {
      if (this.aborted && this.stopPromise) {
        await this.stopPromise
      }
      let snapshot: NativeDownloadSnapshot
      try {
        snapshot = await this.api.snapshot(id)
      } catch (error) {
        this.lastError = errorMessage(error)
        if (!this.aborted) {
          this.stopReason = 'cancel'
          this.aborted = true
          await this.stopNativeForState().catch((stopError: unknown) => {
            this.lastError = `${this.lastError}; native cancel failed: ${errorMessage(stopError)}`
          })
          this.host.failDownload(this.lastError, false, error)
        }
        return
      }
      this.applySnapshot(snapshot)
      const status = snapshot.status
      if (
        status === 'completed' ||
        status === 'error' ||
        status === 'cancelled' ||
        status === 'paused'
      ) {
        if (status === 'completed' || status === 'cancelled') {
          // Rust keeps checkpoint metadata on pause/error for resume. Cancellation is terminal for
          // this manager runtime, which removes staging, so remove the now-orphaned checkpoint too.
          await this.cleanupMetadata()
        }
        return
      }
      if (this.aborted) {
        // The stop command was issued before the native task entered a terminal state; keep
        // polling until pause/cancel is acknowledged so cancellation never leaves writes behind.
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
  }

  private applySnapshot(snapshot: NativeDownloadSnapshot): void {
    // Retain the terminal observation for lifecycle idempotency, but never let a late snapshot
    // resurrect progress after the manager or adapter has committed cancellation.
    this.lastSnapshot = snapshot
    if (this.runtime.state.status === 'cancelled' || this.stopReason === 'cancel') return
    const { state } = this.runtime
    if (snapshot.total !== undefined && snapshot.total !== null) {
      state.totalBytes = snapshot.total
    }

    // Network state and meters.
    for (const nativeNetwork of snapshot.networks) {
      const network = state.networks.find((entry) => entry.id === nativeNetwork.id)
      if (network) {
        network.bytesDownloaded = nativeNetwork.bytesDownloaded
        network.retries = nativeNetwork.retries
        if (nativeNetwork.status === 'failed') {
          network.status = 'failed'
          if (nativeNetwork.error) network.error = nativeNetwork.error
        }
      }
      const previous = this.networkBytes.get(nativeNetwork.id) ?? 0
      if (nativeNetwork.bytesDownloaded > previous) {
        let meter = this.runtime.meters.networks.get(nativeNetwork.id)
        if (!meter) {
          meter = new Meter()
          this.runtime.meters.networks.set(nativeNetwork.id, meter)
        }
        meter.add(nativeNetwork.bytesDownloaded - previous)
        this.networkBytes.set(nativeNetwork.id, nativeNetwork.bytesDownloaded)
      }
    }

    // Connection/stream state and meters.
    const activeIds = new Set<number>()
    for (const connection of snapshot.connections) {
      activeIds.add(connection.workerId)
      let stream = this.streams.get(connection.workerId)
      if (!stream) {
        stream = {
          id: connection.workerId,
          interfaceId: connection.networkId,
          rangeStart: connection.rangeStart ?? 0,
          rangeEnd: connection.rangeEnd ?? null,
          bytesDownloaded: connection.bytesReceived,
          speedBytesPerSec: 0,
          status: 'downloading',
          currentBlockIndex: connection.blockIndex
        }
        this.streams.set(connection.workerId, stream)
      } else {
        stream.interfaceId = connection.networkId
        stream.bytesDownloaded = connection.bytesReceived
        stream.status = 'downloading'
        stream.currentBlockIndex = connection.blockIndex
      }
      const previous = this.connectionBytes.get(connection.workerId) ?? 0
      if (connection.bytesReceived > previous) {
        let meter = this.runtime.meters.connections.get(connection.workerId)
        if (!meter) {
          meter = new Meter()
          this.runtime.meters.connections.set(connection.workerId, meter)
        }
        meter.add(connection.bytesReceived - previous)
        this.connectionBytes.set(connection.workerId, connection.bytesReceived)
      }
    }
    for (const stream of this.streams.values()) {
      if (stream.status === 'downloading' && !activeIds.has(stream.id)) {
        if (snapshot.status === 'completed') stream.status = 'completed'
        else if (snapshot.status === 'paused' || this.runtime.state.status === 'paused') {
          stream.status = 'paused'
        } else if (snapshot.status === 'cancelled') {
          stream.status = 'cancelled'
        } else {
          stream.status = 'completed'
        }
        stream.currentBlockIndex = undefined
        stream.hedge = undefined
        stream.split = undefined
      }
    }
    const streams = [...this.streams.values()].slice(-MAX_STREAMS)
    this.streams = new Map(streams.map((stream) => [stream.id, stream]))
    state.streams = streams
    state.peakStreams = Math.max(
      state.peakStreams,
      snapshot.peakConnections,
      snapshot.activeConnections
    )

    this.updateBlocks(snapshot)
    // A block with a durable prefix may already cover a completed native segment while another
    // connection still has an in-flight portion of that same block. Keep its lifecycle status in
    // sync with the primary stream; byte attribution remains the durable snapshot only.
    for (const stream of streams) {
      if (
        stream.status === 'downloading' &&
        !stream.hedge &&
        !stream.split &&
        stream.currentBlockIndex !== undefined &&
        state.blocks[stream.currentBlockIndex]
      ) {
        state.blocks[stream.currentBlockIndex].status = 'downloading'
      }
    }
    // Native `received` is the scheduler's sum of durable per-segment prefixes. Recompute from the
    // same disjoint segment table instead of trusting a duplicate aggregate that can briefly race
    // per-segment snapshot construction; this also keeps manager-visible progress bounded.
    const received = state.blocks.reduce((sum, block) => sum + block.bytesDownloaded, 0)
    const durableTotal = Math.max(0, snapshot.received)
    state.bytesDownloaded = Math.min(received, durableTotal, state.totalBytes || durableTotal)
    this.host.scheduleUpdate()

    if (snapshot.status === 'error') {
      const message = snapshot.error ?? snapshot.errorCode ?? 'Native Rust download failed'
      this.lastError = message
      const code = snapshot.errorCode ?? errorCodeFromMessage(message)
      if (this.runtime.state.status === 'downloading') {
        this.host.failDownload(message, discardForError(code))
      }
    }
  }

  private updateBlocks(snapshot: NativeDownloadSnapshot): void {
    const { state, blocks } = this.runtime
    const completed = snapshot.status === 'completed'
    const creditedIntervals: Array<{ start: number; end: number; network?: string }> = []
    const disjointBlocks = [...blocks].sort((a, b) => a.rangeStart - b.rangeStart)
    for (const block of disjointBlocks) {
      const knownTotal = snapshot.total ?? (state.totalBytes || undefined)
      const end = block.rangeEnd ?? (knownTotal === undefined ? undefined : knownTotal - 1)
      const length = end === undefined ? undefined : Math.max(0, end - block.rangeStart + 1)
      const byInterface: Record<string, number> = {}
      let downloaded = 0
      for (const segment of snapshot.segments) {
        // Native segment bytes are the durable prefix at this absolute range. Union each
        // intersection before crediting it because malformed/older snapshots can overlap; in-flight
        // connection bytes are deliberately excluded.
        const segmentEnd =
          segment.rangeEnd ?? (knownTotal === undefined ? undefined : knownTotal - 1)
        const overlapStart = Math.max(block.rangeStart, segment.rangeStart)
        const overlapEnd = Math.min(
          end ?? Number.MAX_SAFE_INTEGER,
          segmentEnd ?? Number.MAX_SAFE_INTEGER
        )
        if (overlapStart > overlapEnd) continue
        const prefixEnd = segment.rangeStart + Math.max(0, segment.bytesDownloaded) - 1
        const prefixStart = Math.max(block.rangeStart, segment.rangeStart)
        const prefixStop = Math.min(overlapEnd, prefixEnd)
        if (prefixStart > prefixStop) continue
        let cursor = prefixStart
        for (const interval of creditedIntervals
          .filter((item) => item.end >= prefixStart && item.start <= prefixStop)
          .sort((left, right) => left.start - right.start)) {
          if (interval.start > cursor) {
            const freshEnd = Math.min(prefixStop, interval.start - 1)
            const freshBytes = freshEnd - cursor + 1
            downloaded += freshBytes
            if (segment.interfaceId) {
              byInterface[segment.interfaceId] =
                (byInterface[segment.interfaceId] ?? 0) + freshBytes
            }
          }
          cursor = Math.max(cursor, interval.end + 1)
          if (cursor > prefixStop) break
        }
        if (cursor <= prefixStop) {
          const freshBytes = prefixStop - cursor + 1
          downloaded += freshBytes
          if (segment.interfaceId) {
            byInterface[segment.interfaceId] = (byInterface[segment.interfaceId] ?? 0) + freshBytes
          }
        }
        creditedIntervals.push({
          start: prefixStart,
          end: prefixStop,
          network: segment.interfaceId
        })
      }
      const bounded =
        length === undefined
          ? Math.min(downloaded, snapshot.received)
          : Math.min(downloaded, length)
      block.bytesDownloaded = completed && length !== undefined ? length : bounded
      block.bytesByInterface = byInterface
      const fullyCompletedByNative =
        length !== undefined &&
        block.bytesDownloaded >= length &&
        snapshot.segments
          .filter((segment) => {
            const segmentEnd =
              segment.rangeEnd ?? (knownTotal === undefined ? undefined : knownTotal - 1)
            return (
              segment.rangeStart <= (end ?? Number.MAX_SAFE_INTEGER) &&
              (segmentEnd ?? Number.MAX_SAFE_INTEGER) >= block.rangeStart
            )
          })
          .every((segment) => segment.status === 'completed')
      if (completed || fullyCompletedByNative) {
        block.status = 'completed'
        if (length !== undefined) block.bytesDownloaded = length
      } else if (snapshot.status === 'paused' || snapshot.status === 'cancelled') {
        block.status = 'pending'
      } else if (block.bytesDownloaded > 0 || snapshot.status === 'running') {
        block.status = 'downloading'
      } else {
        block.status = 'pending'
      }
    }
  }
}

export function rustHttpTransferSupported(request: StartHttpDownloadRequest): {
  supported: boolean
  reason?: string
} {
  if (!request.url || !/^https?:\/\//i.test(request.url)) {
    return { supported: false, reason: 'URL scheme is not supported by the Rust HTTP backend' }
  }
  if (request.streamsPerNetwork !== undefined) {
    if (
      !Number.isInteger(request.streamsPerNetwork) ||
      request.streamsPerNetwork < 1 ||
      request.streamsPerNetwork > 16
    ) {
      return {
        supported: false,
        reason: 'streamsPerNetwork is outside the Rust backend limit (1 through 16)'
      }
    }
  }
  return { supported: true }
}
