import { unlink } from 'node:fs/promises'
import type { HttpStreamState, StartHttpDownloadRequest } from '../../shared/types'
import {
  cancelNativeHttpDownload as cancelNativeHttpDownloadDefault,
  getNativeHttpDownloadSnapshot as getNativeHttpDownloadSnapshotDefault,
  initializeNativeCore as initializeNativeCoreDefault,
  pauseNativeHttpDownload as pauseNativeHttpDownloadDefault,
  startNativeHttpDownload as startNativeHttpDownloadDefault,
  updateNativeHttpDownloadSpeedLimit as updateNativeHttpDownloadSpeedLimitDefault,
  type NativeDownloadRequest,
  type NativeDownloadSnapshot,
  type NativeHeaderPair,
  type NativeNetworkConfig,
  type NativeProxyConfig
} from '../native/core'
import { requestHeaders } from './browserContext'
import { testKnobs, testStreamsPerNetwork } from '../testKnobs'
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
  /** Changes the live speed limit (bytes/s; undefined = unlimited) of a running operation. */
  updateSpeed?(id: string, limit?: number): Promise<void>
}

const nativeApi: RustHttpNativeApi = {
  initialize: initializeNativeCoreDefault,
  start: startNativeHttpDownloadDefault,
  snapshot: getNativeHttpDownloadSnapshotDefault,
  pause: pauseNativeHttpDownloadDefault,
  cancel: cancelNativeHttpDownloadDefault,
  updateSpeed: updateNativeHttpDownloadSpeedLimitDefault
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
  private restartPending = false
  /** No usable network right now: the native operation is checkpointed and waits, like TS. */
  private waitingForNetwork = false
  private relinkMode: 'verified' | 'force' | null = null
  private discardCheckpointOnNextStart = false
  /** Speed cap last sent to the running native operation; undefined = unlimited. */
  private lastSpeedLimitSent: number | undefined
  private stopPromise: Promise<void> | null = null
  private stopPromiseReason: 'pause' | 'cancel' | null = null
  private metadataCleanup: Promise<void> | null = null
  private lastSnapshot: NativeDownloadSnapshot | null = null
  private lastError: string | null = null
  private launchedNetworkKey = ''
  private connectionBytes = new Map<number, number>()
  private networkBytes = new Map<string, number>()
  private streams = new Map<number, HttpStreamState>()
  /** Native workers are per-block; the UI's Streams view expects persistent slots. Map active
   * native worker ids onto reusable stream slots so a 4-stream download shows 4 streams. */
  private connectionSlots = new Map<number, number>()
  private unreachableNetworks = new Set<string>()
  private slotOwners = new Map<number, number>()
  /** Persistent stream slots waiting to pick a retried/refreshed block back up: slot -> block. */
  private retryingSlots = new Map<number, number>()
  private nextSlotId = 1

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
      // While initialization/start is still pending no native operation exists yet; buildRequest
      // will read the latest selection when it runs. Once launched, a selection change (user
      // toggles a network, a network fails, addresses move) restarts the native operation from
      // its checkpoint instead of failing the whole download.
      if (!this.nativeId || this.restartPending) return
      const desired = this.desiredNetworks()
      // Compare the full route (ids, devices, source addresses and proxies), not just ids: a
      // network whose DHCP address or adapter changed must restart from the native checkpoint so
      // the new address is used immediately instead of waiting out an old stream's backoff.
      let desiredKey = ''
      if (desired.length > 0) {
        try {
          desiredKey = this.networkKeyFor(desired)
        } catch {
          desiredKey = 'unresolved'
        }
      }
      if (desired.length === 0 || desiredKey !== this.launchedNetworkKey) {
        this.restartForNetworks(desired.length === 0)
      }
      return
    }
    if (this.waitingForNetwork) {
      if (this.desiredNetworks().length === 0) return
      this.waitingForNetwork = false
    }
    if (this.aborted || this.nativeId) return
    this.startNative()
  }

  tick(now: number): void {
    void now
    // Mirrors HttpTransfer.tick: lets the manager refresh network status/limits and call back
    // into reconcile() while native workers run. Snapshots are polled separately by the worker.
    this.host.reconcile()
    // A global speed-limit change in Settings applies live; no pause/resume is needed.
    const limit = this.host.getSpeedLimitForRust?.()
    const status = this.lastSnapshot?.status
    if (
      this.api.updateSpeed &&
      this.nativeId &&
      !this.aborted &&
      status !== 'completed' &&
      status !== 'cancelled' &&
      limit !== this.lastSpeedLimitSent
    ) {
      const id = this.nativeId
      this.lastSpeedLimitSent = limit
      void this.api.updateSpeed(id, limit).catch((error: unknown) => {
        this.lastError = errorMessage(error)
        if (this.runtime.state.status === 'downloading') {
          this.host.failDownload(
            `Rust HTTP backend could not update the speed limit: ${this.lastError}`,
            false,
            error
          )
        }
      })
    }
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
    this.resetRunState()
    this.waitingForNetwork = false
  }

  private resetRunState(): void {
    this.nativeId = null
    this.worker = null
    this.stopPromise = null
    this.stopPromiseReason = null
    this.metadataCleanup = null
    this.aborted = false
    this.stopReason = null
    this.restartPending = false
    this.lastSpeedLimitSent = undefined
    this.lastSnapshot = null
    this.launchedNetworkKey = ''
    this.connectionBytes.clear()
    this.networkBytes.clear()
    this.streams.clear()
    this.connectionSlots.clear()
    this.unreachableNetworks.clear()
    this.slotOwners.clear()
    this.retryingSlots.clear()
    this.nextSlotId = 1
    this.runtime.state.streams = []
  }

  wake(pick: (networkId: string) => boolean, reconnect: (networkId: string) => boolean): void {
    void pick
    void reconnect
    // The native engine owns connection retry/backoff and reconnect decisions.
  }

  systemResumed(now: number): void {
    void now
    // Connections can be dead across sleep while their sockets still look open (especially with
    // long stall timeouts). Checkpoint and restart the native operation at once, like the
    // TypeScript engine's socket reconnect on resume.
    if (this.runtime.state.status === 'downloading' && this.active && this.nativeId) {
      this.restartForNetworks(this.desiredNetworks().length === 0)
    }
  }

  /**
   * The manager adopted a replacement link for this download. A verified relink keeps progress
   * while accepting the new URL/validators; a forced relink rewinds manager blocks, so the native
   * checkpoint must be discarded and that range layout rebuilt from byte zero.
   */
  relinkChanged(force: boolean): void {
    this.relinkMode = force ? 'force' : 'verified'
    if (force) this.discardCheckpointOnNextStart = true
  }

  resetAcceptedVersion(): void {
    this.relinkChanged(true)
  }

  /** The manager published the completed file. The checkpoint was kept until now so a failed
   * publication could be retried; remove it so no stray metadata remains beside the download. */
  async published(): Promise<void> {
    await this.cleanupMetadata()
  }

  async discardCheckpoint(): Promise<void> {
    await this.cleanupMetadata()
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

  private nativeNetworksFor(
    networks: HttpTransferTarget['state']['networks']
  ): NativeNetworkConfig[] {
    const url = new URL(this.runtime.requestPayload.url)
    // Pick a source address matching the literal next-hop host's family (the proxy host when a
    // proxy is enabled, otherwise the target URL's host). Binding a non-loopback LAN source
    // address to a loopback proxy (e.g. 127.0.0.1:10808) fails on Windows and Linux, whereas a
    // loopback source address (e.g. 127.0.0.2 in e2e tests) stays bound to keep adapters distinct.
    const targetHost = url.hostname.replace(/^\[|\]$/g, '')
    return networks.map((network) => {
      const matches = this.host.networks.current?.filter((item) => item.id === network.id) ?? []
      const iface = matches.length === 1 ? matches[0] : undefined
      if (!iface || !iface.device.trim()) {
        throw new Error(
          `ERR_SELECTED_INTERFACE_UNRESOLVED: selected network ${network.id} is no longer available`
        )
      }
      const proxy = this.proxyFor(network.id)
      const nextHop = proxy ? proxy.host.replace(/^\[|\]$/g, '') : targetHost
      const nextHopIsLoopback =
        nextHop.toLowerCase() === 'localhost' || nextHop.startsWith('127.') || nextHop === '::1'
      const nextHopFamily = nextHop.includes(':')
        ? 6
        : /^\d+\.\d+\.\d+\.\d+$/.test(nextHop)
          ? 4
          : null
      const candidate =
        nextHopFamily !== null
          ? iface.addresses.find((address) => address.family === nextHopFamily)
          : iface.addresses.length === 1
            ? iface.addresses[0]
            : undefined
      // Only omit a non-loopback LAN source address when connecting through a loopback proxy
      // (e.g. 127.0.0.1:10808). Direct loopback targets keep the matching-family source address
      // so Linux multi-network loopback tests preserve per-adapter attribution.
      const local =
        candidate &&
        (!proxy ||
          !nextHopIsLoopback ||
          candidate.address.startsWith('127.') ||
          candidate.address === '::1')
          ? candidate
          : undefined
      return {
        id: network.id,
        // Network ids are app identities (and can be aliases such as usb:<serial>); Rust needs
        // the operating-system device name used by its socket-binding implementation.
        interface: iface.device,
        ...(local ? { localAddress: local.address, family: local.family } : {}),
        proxy
      }
    })
  }

  private networkKeyFromConfigs(configs: NativeNetworkConfig[]): string {
    return JSON.stringify(
      configs.map((network) => [
        network.id,
        network.interface ?? '',
        network.localAddress ?? '',
        network.family ?? 0,
        network.proxy ?? null
      ])
    )
  }

  private networkKeyFor(networks: HttpTransferTarget['state']['networks']): string {
    return this.networkKeyFromConfigs(this.nativeNetworksFor(networks))
  }

  private buildRequest(): NativeDownloadRequest {
    const { requestPayload, state, file } = this.runtime
    const networks = this.desiredNetworks()
    if (networks.length === 0) {
      throw new Error('ERR_NO_COMPATIBLE_ROUTE: no enabled network is available for this download')
    }
    const url = new URL(requestPayload.url)
    const nativeNetworks = this.nativeNetworksFor(networks)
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
    // Test runs pin streams through PLEXO_E2E_STREAMS exactly as the TypeScript transfer does;
    // production requests pass their explicit pick or leave Auto to the native seed.
    const requestedStreams =
      requestPayload.streamsPerNetwork ?? testStreamsPerNetwork() ?? undefined
    // Auto starts from the engine's per-network seed and may grow to 32 per network; an explicit
    // pick reserves room for that many streams on every enabled network. 64 is the native cap.
    const maxConnections = Math.min(
      64,
      Math.max(1, (requestedStreams ?? 32) * Math.max(1, networks.length))
    )
    const blockSizeBytes = this.runtime.state.blockSizeBytes
    const stagingPath = file.path
    const request: NativeDownloadRequest = {
      url: requestPayload.url,
      requestedUrl: requestPayload.requestedUrl,
      stagingPath,
      interface: networks[0]?.id,
      maxConnections,
      streamsPerNetwork: requestedStreams,
      ...(Number.isSafeInteger(blockSizeBytes) && blockSizeBytes > 0 ? { blockSizeBytes } : {}),
      slowWarmupMs: testKnobs.slowWarmupMs,
      slowForMs: testKnobs.slowForMs,
      serverBusyForMs: testKnobs.serverBusyForMs,
      silentAfterMs: testKnobs.silentAfterMs,
      networks: nativeNetworks,
      browser,
      headers,
      resume: true,
      verifiedRelink: this.relinkMode === 'verified',
      finalize: false,
      metadataPath: metadataPathFor(stagingPath),
      connectTimeoutMs: testKnobs.connectTimeoutMs,
      stallTimeoutMs: testKnobs.stallTimeoutMs,
      maxRetries: 5,
      retryBaseMs: testKnobs.retryBaseDelayMs,
      maxRedirects: 10,
      checkpointIntervalMs: 1_000
    }
    // The manager already probed this link and planned blocks from that result. Passing it down
    // avoids spending single-use/presigned URLs twice and keeps totals/validators consistent.
    // Zero/unknown sizes are left to the native probe so unknown-length bodies stay supported.
    if (requestPayload.totalBytes > 0) {
      request.probe = {
        finalUrl: requestPayload.url,
        supportsRanges: requestPayload.supportsRanges,
        totalBytes: requestPayload.totalBytes,
        suggestedFileName: requestPayload.suggestedFileName,
        ...(requestPayload.etag !== null && requestPayload.etag !== undefined
          ? { etag: requestPayload.etag }
          : {}),
        ...(requestPayload.lastModified !== null && requestPayload.lastModified !== undefined
          ? { lastModified: requestPayload.lastModified }
          : {}),
        status: requestPayload.supportsRanges ? 206 : 200
      }
    }
    const speedLimit = this.host.getSpeedLimitForRust?.()
    if (speedLimit !== undefined) request.speedLimitBytesPerSec = speedLimit
    this.lastSpeedLimitSent = speedLimit
    this.relinkMode = null
    // Prefer the engine's own browser/auth handling for URL userinfo and cookies; requestHeaders
    // still supplies the UA and any browser referer. Keep custom headers explicit.
    if (!requestPayload.browser && url.username === '' && url.password === '') {
      request.headers = headers
    }
    this.launchedNetworkKey = this.networkKeyFromConfigs(nativeNetworks)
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

  /**
   * Restarts the native operation with the current network selection. The existing operation is
   * paused (which checkpoints metadata) rather than failed; the worker's finally block launches a
   * new operation from that checkpoint once the old one is terminal.
   */
  private restartForNetworks(waitForNetwork = false): void {
    if (this.restartPending || this.stopReason === 'cancel') return
    this.restartPending = true
    this.waitingForNetwork = waitForNetwork
    this.aborted = true
    this.stopReason = 'pause'
    void this.stopNativeForState().catch((error: unknown) => {
      this.restartPending = false
      this.lastError = errorMessage(error)
      if (this.runtime.state.status === 'downloading') {
        this.host.failDownload(
          `Rust HTTP backend could not change networks safely: ${this.lastError}`,
          false,
          error
        )
      }
    })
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
        if (this.discardCheckpointOnNextStart) {
          await unlink(metadataPathFor(this.runtime.file.path)).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error
            }
          )
          this.discardCheckpointOnNextStart = false
        }
        const id = await this.api.start(request)
        this.nativeId = id
        // startHttpDownload can itself be pending when pause/cancel is requested. Preserve that
        // request and apply it before the first normal progress poll.
        if (this.aborted) {
          await this.stopNativeForState()
          await this.poll(id)
          return
        }
        // A network change can arrive after buildRequest captured the route list but before the
        // operation id was known (reconcile ignores changes while a start is pending). Apply it
        // now instead of waiting for the next manager tick, so a network that just came back is
        // used before the remaining networks can finish the download.
        if (!this.restartPending) {
          const desired = this.desiredNetworks()
          let desiredKey = ''
          if (desired.length > 0) {
            try {
              desiredKey = this.networkKeyFor(desired)
            } catch {
              desiredKey = 'unresolved'
            }
          }
          if (desired.length === 0 || desiredKey !== this.launchedNetworkKey) {
            this.restartForNetworks(desired.length === 0)
          }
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
        if (this.restartPending) {
          const waiting = this.waitingForNetwork
          const shouldRestart =
            this.runtime.state.status === 'downloading' &&
            !this.runtime.stop.signal.aborted &&
            this.stopReason !== 'cancel'
          this.restartPending = false
          if (shouldRestart) {
            this.resetRunState()
            // While waiting for a network the native operation stays stopped (no streams) until
            // the manager's reconcile sees a usable network again.
            if (!waiting) this.reconcile()
          } else {
            this.waitingForNetwork = false
          }
        }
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
        if (status === 'cancelled') {
          // Cancellation is terminal for this manager runtime, which removes staging, so remove
          // the now-orphaned checkpoint too. A completed checkpoint is kept until the manager
          // publishes the file and removes the download folder, allowing publication retries.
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
    // Waiting for a network to come back: the native operation was checkpointed and stopped.
    // Keep the visible checkpoint exactly where the network went away; anything written between
    // that observation and the stop is picked up from the native checkpoint on resume.
    if (this.waitingForNetwork && this.restartPending && snapshot.status === 'paused') return
    const { state } = this.runtime
    // A request started with totalBytes 0 means the size was unknown (or an empty file). Keep
    // that representation instead of replacing it with the engine's final byte count at the end.
    if (
      snapshot.total !== undefined &&
      snapshot.total !== null &&
      this.runtime.requestPayload.totalBytes !== 0
    ) {
      state.totalBytes = snapshot.total
    }

    // Network state and meters.
    const recoveredNetworks = new Set<string>()
    for (const nativeNetwork of snapshot.networks) {
      const network = state.networks.find((entry) => entry.id === nativeNetwork.id)
      const wasUnreachable = this.unreachableNetworks.has(nativeNetwork.id)
      if (network) {
        network.bytesDownloaded = nativeNetwork.bytesDownloaded
        network.retries = nativeNetwork.retries
        if (nativeNetwork.status === 'failed') {
          this.unreachableNetworks.delete(nativeNetwork.id)
          if (network.status !== 'failed' && snapshot.status === 'running') {
            // Report the failure through the manager (it emits one network warning while another
            // network still works) and let reconcile restart the native operation without it.
            this.host.failNetwork(
              network,
              new Error(nativeNetwork.error ?? `network ${nativeNetwork.id} failed`)
            )
          }
          network.status = 'failed'
          if (nativeNetwork.error) network.error = nativeNetwork.error
        } else if (nativeNetwork.status === 'unreachable') {
          network.status = 'unreachable'
          this.unreachableNetworks.add(nativeNetwork.id)
        } else if (nativeNetwork.status === 'on') {
          if (network.status === 'unreachable') {
            network.status = 'on'
            network.error = undefined
          }
          if (wasUnreachable) {
            this.unreachableNetworks.delete(nativeNetwork.id)
            recoveredNetworks.add(nativeNetwork.id)
          }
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

    // Connection/stream state and meters. Release slots whose native worker finished so a new
    // per-block worker can take over the same visible stream. A worker that ended while its
    // block waits out a retry/refresh keeps its slot in the retrying state, held for that block.
    const running = snapshot.status === 'running'
    const activeWorkerIds = new Set(snapshot.connections.map((connection) => connection.workerId))
    const clearHeld = (stream: HttpStreamState): void => {
      stream.currentBlockIndex = undefined
      stream.hedge = undefined
      stream.split = undefined
    }
    const segmentFor = (
      blockIndex: number | undefined
    ): NativeDownloadSnapshot['segments'][number] | undefined =>
      blockIndex === undefined
        ? undefined
        : snapshot.segments.find((entry) => entry.index === blockIndex)
    const markRetrying = (slot: number, stream: HttpStreamState, heldBlock: number): void => {
      stream.status = 'retrying'
      clearHeld(stream)
      this.retryingSlots.set(slot, heldBlock)
    }
    for (const [nativeId, slot] of this.connectionSlots) {
      if (activeWorkerIds.has(nativeId)) continue
      this.connectionSlots.delete(nativeId)
      if (this.slotOwners.get(slot) === nativeId) this.slotOwners.delete(slot)
      this.connectionBytes.delete(slot)
      const stream = this.streams.get(slot)
      if (!stream || stream.status !== 'downloading') continue
      const heldBlock = stream.currentBlockIndex
      if (snapshot.status === 'paused') {
        stream.status = 'paused'
        clearHeld(stream)
      } else if (snapshot.status === 'cancelled') {
        stream.status = 'cancelled'
        clearHeld(stream)
      } else if (!running) {
        stream.status = 'completed'
        clearHeld(stream)
      } else {
        const segment = segmentFor(heldBlock)
        if (
          heldBlock !== undefined &&
          segment &&
          segment.status !== 'completed' &&
          segment.attempts > 0
        ) {
          markRetrying(slot, stream, heldBlock)
        } else {
          stream.status = 'completed'
          clearHeld(stream)
        }
      }
    }
    if (!running) this.retryingSlots.clear()

    const activeSlots = new Set<number>()
    for (const connection of snapshot.connections) {
      let slot = this.connectionSlots.get(connection.workerId)
      let reused = false
      if (slot === undefined) {
        let retrySlot: number | undefined
        if (connection.blockIndex !== undefined) {
          for (const [candidate, blockIndex] of this.retryingSlots) {
            if (blockIndex === connection.blockIndex && !this.slotOwners.has(candidate)) {
              retrySlot = candidate
              break
            }
          }
        }
        if (retrySlot !== undefined) {
          slot = retrySlot
          this.retryingSlots.delete(slot)
          reused = true
        } else {
          const free = [...this.streams.values()]
            .filter(
              (candidate) =>
                !this.slotOwners.has(candidate.id) && !this.retryingSlots.has(candidate.id)
            )
            .sort(
              (left, right) =>
                Number(right.interfaceId === connection.networkId) -
                  Number(left.interfaceId === connection.networkId) || left.id - right.id
            )[0]
          slot = free ? free.id : this.nextSlotId++
          reused = true
        }
        this.connectionSlots.set(connection.workerId, slot)
        this.slotOwners.set(slot, connection.workerId)
        this.connectionBytes.delete(slot)
      }
      activeSlots.add(slot)
      let stream = this.streams.get(slot)
      if (!stream) {
        stream = {
          id: slot,
          interfaceId: connection.networkId,
          rangeStart: connection.rangeStart ?? 0,
          rangeEnd: connection.rangeEnd ?? null,
          bytesDownloaded: connection.bytesReceived,
          speedBytesPerSec: 0,
          status: 'downloading',
          currentBlockIndex: connection.blockIndex
        }
        this.streams.set(slot, stream)
      } else {
        if (reused || stream.interfaceId !== connection.networkId) {
          stream.interfaceId = connection.networkId
          stream.rangeStart = connection.rangeStart ?? 0
          stream.rangeEnd = connection.rangeEnd ?? null
        }
        stream.bytesDownloaded = connection.bytesReceived
        stream.status = 'downloading'
        stream.currentBlockIndex = connection.blockIndex
      }
      const previous = this.connectionBytes.get(slot) ?? 0
      if (connection.bytesReceived > previous) {
        let meter = this.runtime.meters.connections.get(slot)
        if (!meter) {
          meter = new Meter()
          this.runtime.meters.connections.set(slot, meter)
        }
        meter.add(connection.bytesReceived - previous)
        this.connectionBytes.set(slot, connection.bytesReceived)
      }
    }
    for (const stream of this.streams.values()) {
      if (stream.status === 'downloading' && !activeSlots.has(stream.id)) {
        const heldBlock = stream.currentBlockIndex
        if (snapshot.status === 'paused' || this.runtime.state.status === 'paused') {
          stream.status = 'paused'
          clearHeld(stream)
        } else if (snapshot.status === 'cancelled') {
          stream.status = 'cancelled'
          clearHeld(stream)
        } else if (!running) {
          stream.status = 'completed'
          clearHeld(stream)
        } else {
          const segment = segmentFor(heldBlock)
          if (
            heldBlock !== undefined &&
            segment &&
            segment.status !== 'completed' &&
            segment.attempts > 0
          ) {
            markRetrying(stream.id, stream, heldBlock)
          } else {
            stream.status = 'completed'
            clearHeld(stream)
          }
        }
      }
    }
    if (running) {
      // A retrying slot might have had its block completed by another worker between polls; do
      // not leave its stream stuck in the retrying state for the rest of the download.
      for (const [slot, blockIndex] of [...this.retryingSlots]) {
        if (this.slotOwners.has(slot)) continue
        const segment = segmentFor(blockIndex)
        if (segment && segment.status !== 'completed') continue
        const stream = this.streams.get(slot)
        if (stream && stream.status === 'retrying') {
          stream.status = 'completed'
          clearHeld(stream)
        }
        this.retryingSlots.delete(slot)
      }
      // A block waiting out a retry/refresh backoff must be visible as a retrying stream even
      // if no polled snapshot ever caught its worker while it was active (very fast blocks).
      // At most one such synthetic row per network: real retrying slots already represent
      // failed workers, and a long outage can leave many queued blocks with attempts > 0.
      const represented = new Set(this.retryingSlots.values())
      const busyInterfaces = new Set(
        [...this.streams.values()]
          .filter((stream) => stream.status === 'downloading' || stream.status === 'retrying')
          .map((stream) => stream.interfaceId)
      )
      for (const segment of snapshot.segments) {
        const synthInterface =
          segment.interfaceId ??
          state.networks.find((network) => network.enabled)?.id ??
          state.networks[0]?.id ??
          ''
        if (
          segment.status === 'completed' ||
          segment.status === 'downloading' ||
          segment.attempts === 0 ||
          represented.has(segment.index) ||
          busyInterfaces.has(synthInterface)
        ) {
          continue
        }
        let slot: number
        const free = [...this.streams.values()]
          .filter(
            (candidate) =>
              candidate.status !== 'retrying' &&
              !this.slotOwners.has(candidate.id) &&
              !this.retryingSlots.has(candidate.id)
          )
          .sort((left, right) => right.id - left.id)[0]
        if (free) {
          slot = free.id
        } else {
          slot = this.nextSlotId++
        }
        const interfaceId =
          segment.interfaceId ??
          state.networks.find((network) => network.enabled)?.id ??
          state.networks[0]?.id ??
          ''
        const stream: HttpStreamState = {
          id: slot,
          interfaceId,
          rangeStart: segment.rangeStart,
          rangeEnd: segment.rangeEnd ?? null,
          bytesDownloaded: segment.bytesDownloaded,
          speedBytesPerSec: 0,
          status: 'retrying'
        }
        this.streams.set(slot, stream)
        this.retryingSlots.set(slot, segment.index)
        represented.add(segment.index)
        busyInterfaces.add(interfaceId)
      }
    }
    // A network that just came back reports fresh active connections; drop leftover synthetic
    // rows for it so its visible stream count matches what is actually running again.
    for (const id of recoveredNetworks) {
      for (const stream of [...this.streams.values()]) {
        if (stream.interfaceId !== id) continue
        if (stream.status === 'downloading' && activeSlots.has(stream.id)) continue
        this.streams.delete(stream.id)
        this.retryingSlots.delete(stream.id)
        this.slotOwners.delete(stream.id)
        this.connectionBytes.delete(stream.id)
        for (const [workerId, slot] of [...this.connectionSlots]) {
          if (slot === stream.id) this.connectionSlots.delete(workerId)
        }
      }
    }
    if (!running) {
      for (const stream of this.streams.values()) {
        if (stream.status !== 'retrying') continue
        stream.status =
          snapshot.status === 'paused' || this.runtime.state.status === 'paused'
            ? 'paused'
            : snapshot.status === 'cancelled'
              ? 'cancelled'
              : 'completed'
        clearHeld(stream)
      }
    }
    // A download fast enough to finish before the first running snapshot was polled never
    // created visible slots. Preserve its concurrency as completed streams, like the reference
    // backend's persistent stream rows.
    if (snapshot.status === 'completed' && this.streams.size === 0) {
      const count = Math.max(0, Math.min(MAX_STREAMS, snapshot.peakConnections))
      const withBytes = snapshot.networks.filter((network) => network.bytesDownloaded > 0)
      const pool = withBytes.length > 0 ? withBytes : snapshot.networks
      for (let index = 0; index < count; index++) {
        const id = index + 1
        const interfaceId =
          pool.length > 0
            ? pool[index % pool.length].id
            : (state.networks.find((network) => network.enabled)?.id ?? state.networks[0]?.id ?? '')
        this.streams.set(id, {
          id,
          interfaceId,
          rangeStart: 0,
          rangeEnd: snapshot.total ?? null,
          bytesDownloaded: 0,
          speedBytesPerSec: 0,
          status: 'completed'
        })
      }
    }
    // A network that has been marked unreachable keeps a single probing stream; retire its other
    // visible rows like the reference backend does, so stream counts reflect what is actually
    // running and room is made when the network recovers.
    if (running) {
      for (const nativeNetwork of snapshot.networks) {
        if (nativeNetwork.status !== 'unreachable') continue
        const candidates = [...this.streams.values()].filter(
          (stream) => stream.interfaceId === nativeNetwork.id
        )
        if (candidates.length <= 1) continue
        const keep =
          candidates.find((stream) => stream.status === 'downloading') ??
          candidates.find((stream) => stream.status === 'retrying')
        for (const stream of candidates) {
          if (stream === keep) continue
          this.streams.delete(stream.id)
          this.retryingSlots.delete(stream.id)
          this.slotOwners.delete(stream.id)
          this.connectionBytes.delete(stream.id)
          for (const [workerId, slot] of [...this.connectionSlots]) {
            if (slot === stream.id) this.connectionSlots.delete(workerId)
          }
        }
      }
    }
    const allStreams = [...this.streams.values()]
    let streams = allStreams.slice(-MAX_STREAMS)
    if (allStreams.length > MAX_STREAMS) {
      // Keep active and retrying streams even when old completed rows push the list over the
      // visible cap; only then drop the oldest idle rows and purge every map pointing at them.
      const mustKeep = new Set<number>([...activeSlots, ...this.retryingSlots.keys()])
      streams = allStreams
        .sort(
          (left, right) =>
            Number(mustKeep.has(right.id)) - Number(mustKeep.has(left.id)) || right.id - left.id
        )
        .slice(0, MAX_STREAMS)
        .sort((left, right) => left.id - right.id)
    }
    this.streams = new Map(streams.map((stream) => [stream.id, stream]))
    const keptSlots = new Set(streams.map((stream) => stream.id))
    for (const slot of [...this.retryingSlots.keys()]) {
      if (!keptSlots.has(slot)) this.retryingSlots.delete(slot)
    }
    for (const slot of [...this.slotOwners.keys()]) {
      if (!keptSlots.has(slot)) this.slotOwners.delete(slot)
    }
    for (const slot of [...this.connectionBytes.keys()]) {
      if (!keptSlots.has(slot)) this.connectionBytes.delete(slot)
    }
    for (const [workerId, slot] of [...this.connectionSlots]) {
      if (!keptSlots.has(slot)) this.connectionSlots.delete(workerId)
    }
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
    const terminalPending = snapshot.status === 'paused' || snapshot.status === 'cancelled'
    const creditedIntervals: Array<{ start: number; end: number; network?: string }> = []
    const disjointBlocks = [...blocks].sort((a, b) => a.rangeStart - b.rangeStart)
    const knownTotal = snapshot.total ?? (state.totalBytes || undefined)
    const fallbackInterface =
      state.networks.find((network) => network.enabled)?.id ?? state.networks[0]?.id
    for (const block of disjointBlocks) {
      const end = block.rangeEnd ?? (knownTotal === undefined ? undefined : knownTotal - 1)
      const length = end === undefined ? undefined : Math.max(0, end - block.rangeStart + 1)
      const byInterface: Record<string, number> = {}
      let downloaded = 0
      const overlapping: typeof snapshot.segments = []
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
        overlapping.push(segment)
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
      let bytes = completed && length !== undefined ? length : bounded
      const fullyCompletedByNative =
        length !== undefined &&
        bytes >= length &&
        overlapping.length > 0 &&
        overlapping.every((segment) => segment.status === 'completed')
      if (completed || fullyCompletedByNative) {
        block.status = 'completed'
        if (length !== undefined) bytes = length
      } else if (terminalPending) {
        block.status = 'pending'
      } else if (overlapping.some((segment) => segment.status === 'downloading')) {
        block.status = 'downloading'
      } else {
        block.status = 'pending'
      }
      // The manager's invariant is that every block's attribution adds up to its bytes. Native
      // segments carry the delivering network; a historical segment without an owner (or a
      // completed file whose segment rows were collapsed) falls back to the block's network or
      // the download's first network so the sum always matches.
      let attributed = Object.values(byInterface).reduce((sum, value) => sum + value, 0)
      if (attributed < bytes) {
        const owner =
          overlapping.find((segment) => segment.interfaceId)?.interfaceId ?? fallbackInterface
        if (owner) {
          byInterface[owner] = (byInterface[owner] ?? 0) + (bytes - attributed)
          attributed = bytes
        }
      } else if (attributed > bytes) {
        let excess = attributed - bytes
        for (const key of Object.keys(byInterface).reverse()) {
          if (excess <= 0) break
          const take = Math.min(byInterface[key], excess)
          byInterface[key] -= take
          excess -= take
          if (byInterface[key] === 0) delete byInterface[key]
        }
      }
      block.bytesDownloaded = bytes
      block.bytesByInterface = byInterface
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
      request.streamsPerNetwork > 32
    ) {
      return {
        supported: false,
        reason: 'streamsPerNetwork is outside the Rust backend limit (1 through 32)'
      }
    }
  }
  return { supported: true }
}
