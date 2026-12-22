import { connect as netConnect, type Socket } from 'node:net'
import type { TLSSocket } from 'node:tls'
import type { ProxyConfig } from '../../shared/types'
import { createProxyConnection } from '../network/proxyTunnel'

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000
const CLOSE_ERROR = new Error('NetSocket was closed')

/**
 * Config passed through GramJS's `proxy` option into `TelegramProxySocket`.
 * Deliberately omits `MTProxy` so GramJS routes all connections (main client,
 * auto-reconnects, DC migrations and exported download senders) through this socket.
 */
export interface TelegramSocketProxy {
  proxy?: ProxyConfig
  connectTimeoutMs?: number
  /** Aborts any in-flight connect or active socket when the owning TelegramClient is torn down. */
  signal?: AbortSignal
}

/**
 * GramJS `networkSocket`-compatible TCP transport backed by Plexo's proxy tunnel layer.
 * Unlike GramJS's built-in `PromisedNetSockets` (which only handles SOCKS4/5), this supports
 * HTTP CONNECT, HTTPS CONNECT, SOCKS4 and SOCKS5 proxies as well as direct TCP with an explicit
 * connect timeout so blocked direct routes fail fast instead of hanging on OS SYN timeouts.
 */
export class TelegramProxySocket {
  private readonly config?: TelegramSocketProxy
  private client?: Socket | TLSSocket
  private connectAbort: AbortController | null = null
  private externalSignal?: AbortSignal
  private externalAbortHandler?: () => void
  private chunks: Buffer[] = []
  private bufferedBytes = 0
  private waiter: (() => void) | null = null
  private closed = true

  constructor(proxy?: TelegramSocketProxy) {
    this.config = proxy
  }

  private detachExternalSignal(): void {
    if (this.externalSignal && this.externalAbortHandler) {
      this.externalSignal.removeEventListener('abort', this.externalAbortHandler)
    }
    this.externalSignal = undefined
    this.externalAbortHandler = undefined
  }

  private wakeWaiter(): void {
    const wake = this.waiter
    if (wake) {
      this.waiter = null
      wake()
    }
  }

  private extractBytes(maxBytes: number): Buffer {
    if (maxBytes <= 0 || this.bufferedBytes === 0) return Buffer.alloc(0)
    const take = Math.min(maxBytes, this.bufferedBytes)
    const first = this.chunks[0]
    if (first && first.length === take) {
      this.chunks.shift()
      this.bufferedBytes -= take
      return first
    }
    if (first && first.length > take) {
      const slice = first.subarray(0, take)
      this.chunks[0] = first.subarray(take)
      this.bufferedBytes -= take
      return slice
    }
    const out = Buffer.allocUnsafe(take)
    let offset = 0
    while (offset < take && this.chunks.length > 0) {
      const head = this.chunks[0]
      const remaining = take - offset
      if (head.length <= remaining) {
        head.copy(out, offset)
        offset += head.length
        this.chunks.shift()
      } else {
        head.copy(out, offset, 0, remaining)
        this.chunks[0] = head.subarray(remaining)
        offset += remaining
      }
    }
    this.bufferedBytes -= take
    return out
  }

  async connect(port: number, ip: string): Promise<this> {
    this.chunks = []
    this.bufferedBytes = 0
    this.closed = true
    this.connectAbort?.abort()
    this.detachExternalSignal()

    const externalSignal = this.config?.signal
    if (externalSignal?.aborted) {
      throw CLOSE_ERROR
    }

    const timeoutMs = this.config?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    const abort = new AbortController()
    this.connectAbort = abort
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      abort.abort()
    }, timeoutMs)
    timer.unref?.()

    if (externalSignal) {
      const onExternalAbort = (): void => {
        abort.abort()
        void this.close()
      }
      this.externalSignal = externalSignal
      this.externalAbortHandler = onExternalAbort
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    let socket: Socket | TLSSocket
    try {
      const proxy = this.config?.proxy
      if (proxy?.enabled) {
        try {
          socket = await createProxyConnection(
            undefined,
            ip,
            port,
            false,
            proxy,
            undefined,
            abort.signal
          )
        } catch (error) {
          // Strict HTTP(S) proxies sometimes forbid CONNECT to port 80 while allowing port 443;
          // Telegram MTProto servers speak the same TCPFull protocol on both ports.
          const isHttpProxy = proxy.type === 'http' || proxy.type === 'https'
          const rejectedPort80 =
            port === 80 &&
            isHttpProxy &&
            !abort.signal.aborted &&
            error instanceof Error &&
            /\b40[35]\b/.test(error.message)
          if (!rejectedPort80) throw error
          socket = await createProxyConnection(
            undefined,
            ip,
            443,
            false,
            proxy,
            undefined,
            abort.signal
          )
        }
      } else {
        socket = await connectDirectTcp(ip, port, abort.signal)
      }
    } catch (error) {
      clearTimeout(timer)
      if (this.connectAbort === abort) this.connectAbort = null
      this.detachExternalSignal()
      if (timedOut) {
        throw new Error(`Timed out connecting to Telegram (${ip}:${port})`)
      }
      throw error
    }
    clearTimeout(timer)
    if (this.connectAbort === abort) this.connectAbort = null

    if (abort.signal.aborted || externalSignal?.aborted || socket.destroyed) {
      socket.destroy()
      this.detachExternalSignal()
      throw CLOSE_ERROR
    }

    this.client = socket
    this.closed = false
    socket.setNoDelay(true)

    socket.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) return
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      this.bufferedBytes += chunk.length
      this.wakeWaiter()
    })
    socket.on('end', () => {
      this.closed = true
      this.wakeWaiter()
    })
    socket.on('error', () => {
      this.closed = true
      this.wakeWaiter()
    })
    socket.on('close', () => {
      this.closed = true
      this.detachExternalSignal()
      this.wakeWaiter()
    })
    // proxyTunnel leaves sockets in paused mode with unshifted remainder bytes; resuming delivers
    // any buffered bytes followed by live MTProto traffic.
    socket.resume()
    return this
  }

  async readExactly(count: number): Promise<Buffer> {
    if (count <= 0) return Buffer.alloc(0)
    const parts: Buffer[] = []
    let remaining = count
    while (remaining > 0) {
      const chunk = await this.read(remaining)
      parts.push(chunk)
      remaining -= chunk.length
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts)
  }

  async read(maxBytes: number): Promise<Buffer> {
    if (maxBytes <= 0) return Buffer.alloc(0)
    while (this.bufferedBytes === 0) {
      if (this.closed) throw CLOSE_ERROR
      await new Promise<void>((resolve) => {
        this.waiter = resolve
      })
    }
    return this.extractBytes(maxBytes)
  }

  async readAll(): Promise<Buffer> {
    while (this.bufferedBytes === 0) {
      if (this.closed) throw CLOSE_ERROR
      await new Promise<void>((resolve) => {
        this.waiter = resolve
      })
    }
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks)
    this.chunks = []
    this.bufferedBytes = 0
    return all
  }

  write(data: Buffer): void {
    if (this.closed || !this.client || this.client.destroyed) {
      throw CLOSE_ERROR
    }
    this.client.write(data)
  }

  async close(): Promise<void> {
    this.closed = true
    this.connectAbort?.abort()
    this.connectAbort = null
    this.detachExternalSignal()
    if (this.client) {
      const socket = this.client
      this.client = undefined
      socket.destroy()
      socket.unref()
    }
    this.wakeWaiter()
  }

  toString(): string {
    const proxy = this.config?.proxy
    if (proxy?.enabled) {
      return `TelegramProxySocket(${proxy.type}://${proxy.host}:${proxy.port})`
    }
    return 'TelegramProxySocket(direct)'
  }
}

function connectDirectTcp(host: string, port: number, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const socket = netConnect({ host, port })
    const cleanup = (): void => {
      socket.off('connect', onConnect)
      socket.off('error', onError)
      socket.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const onConnect = (): void => {
      cleanup()
      resolve(socket)
    }
    const onError = (error: Error): void => {
      cleanup()
      socket.destroy()
      reject(error)
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error(`Connection to ${host}:${port} closed before connecting`))
    }
    const onAbort = (): void => {
      cleanup()
      socket.destroy()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    socket.once('connect', onConnect)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}
