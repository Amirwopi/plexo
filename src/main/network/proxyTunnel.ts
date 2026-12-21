import { isIP, Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import type { ProxyConfig } from '../../shared/types'
import { connectFrom } from './deviceBinding'

const PROXY_CONNECT_TIMEOUT_MS = 15_000
const MAX_HTTP_HEADER_BYTES = 16 * 1024

const abortError = (): DOMException => new DOMException('Aborted', 'AbortError')

/** URL.hostname brackets IPv6 literals; sockets and isIP expect the bare address. */
function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** Formats `host:port` for an HTTP CONNECT request line and Host header (authority-form). */
function formatAuthority(host: string, port: number): string {
  const bare = stripIpv6Brackets(host)
  return `${bare.includes(':') ? `[${bare}]` : bare}:${port}`
}

/** Converts a numeric IPv6 literal (already accepted by net.isIP) to 16 bytes for SOCKS5. */
function ipv6ToBuffer(address: string): Buffer {
  if (address.includes('%')) {
    throw new Error('IPv6 zone identifiers are not supported through SOCKS5')
  }
  let text = address
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const parts = tail.split('.').map(Number)
    if (
      parts.length !== 4 ||
      parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    ) {
      throw new Error(`Invalid IPv6 address: ${address}`)
    }
    const high = ((parts[0] << 8) | parts[1]).toString(16)
    const low = ((parts[2] << 8) | parts[3]).toString(16)
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`
  }
  const compression = text.indexOf('::')
  const leftText = compression === -1 ? text : text.slice(0, compression)
  const rightText = compression === -1 ? '' : text.slice(compression + 2)
  const left = leftText ? leftText.split(':') : []
  const right = rightText ? rightText.split(':') : []
  const groups =
    compression === -1
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  if (groups.length !== 8) {
    throw new Error(`Invalid IPv6 address: ${address}`)
  }
  const bytes = Buffer.alloc(16)
  for (let i = 0; i < groups.length; i++) {
    if (!/^[0-9a-f]{1,4}$/i.test(groups[i])) {
      throw new Error(`Invalid IPv6 address: ${address}`)
    }
    bytes.writeUInt16BE(parseInt(groups[i], 16), i * 2)
  }
  return bytes
}

/** Reads exactly `length` bytes from a socket, or rejects on error, close, timeout, or abort. */
function readExactBytes(
  socket: Socket | TLSSocket,
  length: number,
  signal?: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)

    const cleanup = (): void => {
      socket.removeListener('readable', onReadable)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      socket.removeListener('timeout', onTimeout)
      signal?.removeEventListener('abort', onAbort)
    }

    // Paused-mode reads: once the listener is gone, what follows stays buffered for whoever reads
    // the tunnel next. A 'data' listener would leave the socket flowing with no one listening, and
    // drop what a server sends first (an NNTP greeting).
    const onReadable = (): void => {
      let chunk: Buffer | null
      while ((chunk = socket.read() as Buffer | null) !== null) {
        buffer = Buffer.concat([buffer, chunk])
        if (buffer.length >= length) {
          cleanup()
          const result = buffer.subarray(0, length)
          const remainder = buffer.subarray(length)
          if (remainder.length > 0) {
            socket.unshift(remainder)
          }
          resolve(result)
          return
        }
      }
    }

    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }

    const onClose = (): void => {
      cleanup()
      reject(new Error('Proxy connection closed unexpectedly'))
    }

    const onTimeout = (): void => {
      cleanup()
      socket.destroy()
      reject(new Error('Proxy connection timed out while reading response'))
    }

    const onAbort = (): void => {
      cleanup()
      socket.destroy()
      reject(abortError())
    }

    if (signal?.aborted) {
      socket.destroy()
      return reject(abortError())
    }
    if (socket.destroyed) {
      return reject(new Error('Proxy connection closed unexpectedly'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.on('readable', onReadable)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.once('timeout', onTimeout)
  })
}

/** Reads data until `\r\n\r\n` HTTP header delimiter is reached. */
function readHttpHeaders(
  socket: Socket | TLSSocket,
  signal?: AbortSignal
): Promise<{ headers: string; status: number }> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)

    const cleanup = (): void => {
      socket.removeListener('readable', onReadable)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      socket.removeListener('timeout', onTimeout)
      signal?.removeEventListener('abort', onAbort)
    }

    // Paused-mode reads, as in readExactBytes.
    const onReadable = (): void => {
      let chunk: Buffer | null
      while ((chunk = socket.read() as Buffer | null) !== null) {
        buffer = Buffer.concat([buffer, chunk])
        const delimiterIndex = buffer.indexOf('\r\n\r\n')
        if (delimiterIndex !== -1) {
          cleanup()
          if (delimiterIndex > MAX_HTTP_HEADER_BYTES) {
            socket.destroy()
            reject(new Error('Proxy CONNECT failed: response headers too large'))
            return
          }
          const headerText = buffer.subarray(0, delimiterIndex).toString('utf-8')
          const statusMatch = /^HTTP\/\d\.\d[ \t]+(\d{3})(?:[ \t]|$)/i.exec(headerText)
          if (!statusMatch) {
            socket.destroy()
            reject(new Error('Proxy CONNECT failed: malformed response status line'))
            return
          }
          const remainder = buffer.subarray(delimiterIndex + 4)
          if (remainder.length > 0) {
            socket.unshift(remainder)
          }
          resolve({ headers: headerText, status: parseInt(statusMatch[1], 10) })
          return
        }
        if (buffer.length > MAX_HTTP_HEADER_BYTES) {
          cleanup()
          socket.destroy()
          reject(new Error('Proxy CONNECT failed: response headers too large'))
          return
        }
      }
    }

    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }

    const onClose = (): void => {
      cleanup()
      reject(new Error('Proxy connection closed while reading response headers'))
    }

    const onTimeout = (): void => {
      cleanup()
      socket.destroy()
      reject(new Error('Proxy connection timed out while waiting for HTTP response'))
    }

    const onAbort = (): void => {
      cleanup()
      socket.destroy()
      reject(abortError())
    }

    if (signal?.aborted) {
      socket.destroy()
      return reject(abortError())
    }
    if (socket.destroyed) {
      return reject(new Error('Proxy connection closed while reading response headers'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.on('readable', onReadable)
    socket.once('error', onError)
    socket.once('close', onClose)
    socket.once('timeout', onTimeout)
  })
}

/** Establishes an HTTP CONNECT tunnel through an HTTP or HTTPS proxy. */
async function connectHttpTunnel(
  localAddress: string | undefined,
  targetHost: string,
  targetPort: number,
  proxy: ProxyConfig,
  device?: string,
  signal?: AbortSignal
): Promise<Socket | TLSSocket> {
  if (signal?.aborted) throw abortError()
  const isHttpsProxy = proxy.type === 'https'
  const proxyHost = stripIpv6Brackets(proxy.host)
  const authority = formatAuthority(targetHost, targetPort)

  // 1. Connect TCP socket bound to interface
  const rawSocket: Socket = connectFrom(localAddress, proxyHost, proxy.port, device)

  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      rawSocket.off('connect', onConnect)
      rawSocket.off('error', onError)
      rawSocket.off('timeout', onTimeout)
      rawSocket.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onConnect = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      rawSocket.destroy()
      reject(err)
    }
    const onTimeout = (): void => {
      cleanup()
      rawSocket.destroy()
      reject(new Error(`Connecting to proxy ${proxy.host}:${proxy.port} timed out`))
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error(`Proxy connection to ${proxy.host}:${proxy.port} closed before connecting`))
    }
    const onAbort = (): void => {
      cleanup()
      rawSocket.destroy()
      reject(abortError())
    }

    if (signal?.aborted) {
      rawSocket.destroy()
      return reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    rawSocket.once('connect', onConnect)
    rawSocket.once('error', onError)
    rawSocket.once('timeout', onTimeout)
    rawSocket.once('close', onClose)
    rawSocket.setTimeout(PROXY_CONNECT_TIMEOUT_MS)
  })

  // 2. If HTTPS proxy, wrap in TLS to proxy first
  let proxySocket: Socket | TLSSocket = rawSocket
  if (isHttpsProxy) {
    proxySocket = await new Promise<TLSSocket>((resolve, reject) => {
      let tls: TLSSocket
      try {
        tls = tlsConnect({
          socket: rawSocket,
          servername: isIP(proxyHost) ? undefined : proxyHost
        })
      } catch (error) {
        rawSocket.destroy()
        reject(error)
        return
      }
      rawSocket.setTimeout(0)
      const cleanup = (): void => {
        tls.off('secureConnect', onSecure)
        tls.off('error', onError)
        tls.off('timeout', onTimeout)
        tls.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
      }
      const fail = (error: Error): void => {
        cleanup()
        tls.destroy()
        rawSocket.destroy()
        reject(error)
      }
      const onSecure = (): void => {
        cleanup()
        resolve(tls)
      }
      const onError = (err: Error): void => fail(err)
      const onTimeout = (): void => {
        fail(new Error(`TLS handshake to proxy ${proxy.host}:${proxy.port} timed out`))
      }
      const onClose = (): void => {
        fail(
          new Error(`TLS connection to proxy ${proxy.host}:${proxy.port} closed during handshake`)
        )
      }
      const onAbort = (): void => fail(abortError())

      if (signal?.aborted) return fail(abortError())
      signal?.addEventListener('abort', onAbort, { once: true })

      tls.once('secureConnect', onSecure)
      tls.once('error', onError)
      tls.once('timeout', onTimeout)
      tls.once('close', onClose)
      tls.setTimeout(PROXY_CONNECT_TIMEOUT_MS)
    })
    rawSocket.setTimeout(0)
  }

  proxySocket.setTimeout(PROXY_CONNECT_TIMEOUT_MS)

  // 3. Send HTTP CONNECT request
  let connectRequest = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`
  if (proxy.username || proxy.password) {
    const user = proxy.username ?? ''
    const password = proxy.password ?? ''
    const credentials = Buffer.from(`${user}:${password}`).toString('base64')
    connectRequest += `Proxy-Authorization: Basic ${credentials}\r\n`
  }
  connectRequest += `User-Agent: Plexo/1.0\r\nProxy-Connection: Keep-Alive\r\n\r\n`

  proxySocket.write(connectRequest)

  // 4. Read HTTP 200 response
  const { status, headers } = await readHttpHeaders(proxySocket, signal)
  if (status < 200 || status >= 300) {
    proxySocket.destroy()
    if (status === 407) {
      throw new Error(`Proxy authentication required (HTTP 407) on ${proxy.host}:${proxy.port}`)
    }
    const firstLine = headers.split('\r\n')[0] || `HTTP ${status}`
    throw new Error(`Proxy CONNECT failed: ${firstLine}`)
  }

  proxySocket.setTimeout(0)
  return proxySocket
}

/** Establishes a SOCKS5 tunnel with optional username/password authentication (RFC 1928 / RFC 1929). */
async function connectSocks5Tunnel(
  localAddress: string | undefined,
  targetHost: string,
  targetPort: number,
  proxy: ProxyConfig,
  device?: string,
  signal?: AbortSignal
): Promise<Socket> {
  if (signal?.aborted) throw abortError()
  const host = stripIpv6Brackets(targetHost)
  const hasAuth = Boolean(proxy.username) || Boolean(proxy.password)
  const user = Buffer.from(proxy.username ?? '', 'utf-8')
  const pass = Buffer.from(proxy.password ?? '', 'utf-8')
  if (hasAuth && (user.length > 255 || pass.length > 255)) {
    throw new Error('SOCKS5 credentials are too long (maximum 255 bytes each)')
  }
  const authRequest = Buffer.concat([
    Buffer.from([0x01, user.length]),
    user,
    Buffer.from([pass.length]),
    pass
  ])

  // Connect command address field: [ATYP, ADDR]
  let addrBuf: Buffer
  const ipType = isIP(host)
  if (ipType === 4) {
    addrBuf = Buffer.from([0x01, ...host.split('.').map(Number)])
  } else if (ipType === 6) {
    // SOCKS5 IPv6 address (0x04)
    addrBuf = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(host)])
  } else {
    // SOCKS5h Domain name address (0x03)
    const hostBuf = Buffer.from(host, 'utf-8')
    if (hostBuf.length === 0 || hostBuf.length > 255) {
      throw new Error(`SOCKS5 destination host name is invalid: ${targetHost}`)
    }
    addrBuf = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
  }
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(targetPort, 0)
  const connectBuf = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf])

  const proxyHost = stripIpv6Brackets(proxy.host)
  const socket = connectFrom(localAddress, proxyHost, proxy.port, device)

  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      socket.off('connect', onConnect)
      socket.off('error', onError)
      socket.off('timeout', onTimeout)
      socket.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onConnect = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      socket.destroy()
      reject(err)
    }
    const onTimeout = (): void => {
      cleanup()
      socket.destroy()
      reject(new Error(`Connecting to SOCKS5 proxy ${proxy.host}:${proxy.port} timed out`))
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error(`Connection to SOCKS5 proxy ${proxy.host}:${proxy.port} closed`))
    }
    const onAbort = (): void => {
      cleanup()
      socket.destroy()
      reject(abortError())
    }

    if (signal?.aborted) {
      socket.destroy()
      return reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.once('connect', onConnect)
    socket.once('error', onError)
    socket.once('timeout', onTimeout)
    socket.once('close', onClose)
    socket.setTimeout(PROXY_CONNECT_TIMEOUT_MS)
  })

  socket.setTimeout(PROXY_CONNECT_TIMEOUT_MS)

  // Handshake greeting: [VER=0x05, NMETHODS, METHODS...]
  const greeting = hasAuth
    ? Buffer.from([0x05, 0x02, 0x00, 0x02]) // No Auth (0x00) & User/Password (0x02)
    : Buffer.from([0x05, 0x01, 0x00]) // No Auth (0x00)
  socket.write(greeting)

  const methodResponse = await readExactBytes(socket, 2, signal)
  if (methodResponse[0] !== 0x05) {
    socket.destroy()
    throw new Error(`Invalid SOCKS5 version response (${methodResponse[0]})`)
  }

  const selectedMethod = methodResponse[1]
  if (selectedMethod === 0xff) {
    socket.destroy()
    throw new Error('SOCKS5 proxy rejected authentication methods')
  }
  if (selectedMethod !== 0x00 && !(hasAuth && selectedMethod === 0x02)) {
    socket.destroy()
    throw new Error(
      `SOCKS5 proxy selected an unsupported authentication method (0x${selectedMethod.toString(16).padStart(2, '0')})`
    )
  }

  // Handle Username/Password sub-negotiation (RFC 1929)
  if (selectedMethod === 0x02) {
    socket.write(authRequest)

    const authResponse = await readExactBytes(socket, 2, signal)
    if (authResponse[0] !== 0x01) {
      socket.destroy()
      throw new Error(`Invalid SOCKS5 authentication version response (${authResponse[0]})`)
    }
    if (authResponse[1] !== 0x00) {
      socket.destroy()
      throw new Error(`SOCKS5 authentication failed on ${proxy.host}:${proxy.port}`)
    }
  }

  socket.write(connectBuf)

  // Read response: [VER, REP, RSV, ATYP, BND.ADDR, BND.PORT]
  const header = await readExactBytes(socket, 4, signal)
  if (header[0] !== 0x05) {
    socket.destroy()
    throw new Error(`Invalid SOCKS5 reply version (${header[0]})`)
  }
  const rep = header[1]
  if (rep !== 0x00) {
    socket.destroy()
    const errorMessages: Record<number, string> = {
      0x01: 'General SOCKS server failure',
      0x02: 'Connection not allowed by ruleset',
      0x03: 'Network unreachable',
      0x04: 'Host unreachable',
      0x05: 'Connection refused',
      0x06: 'TTL expired',
      0x07: 'Command not supported',
      0x08: 'Address type not supported'
    }
    throw new Error(
      `SOCKS5 connection to ${targetHost}:${targetPort} failed: ${errorMessages[rep] || `Error code 0x${rep.toString(16)}`}`
    )
  }
  if (header[2] !== 0x00) {
    socket.destroy()
    throw new Error(`Invalid SOCKS5 reply reserved byte (${header[2]})`)
  }

  // Read remaining bound address and port to clean socket buffer
  const atyp = header[3]
  if (atyp === 0x01) {
    await readExactBytes(socket, 4 + 2, signal) // 4 bytes IPv4 + 2 bytes port
  } else if (atyp === 0x03) {
    const lenBuf = await readExactBytes(socket, 1, signal)
    await readExactBytes(socket, lenBuf[0] + 2, signal)
  } else if (atyp === 0x04) {
    await readExactBytes(socket, 16 + 2, signal)
  } else {
    socket.destroy()
    throw new Error(`SOCKS5 proxy returned an unknown address type (${atyp})`)
  }

  socket.setTimeout(0)
  return socket
}

/** Establishes a SOCKS4 / SOCKS4a tunnel. */
async function connectSocks4Tunnel(
  localAddress: string | undefined,
  targetHost: string,
  targetPort: number,
  proxy: ProxyConfig,
  device?: string,
  signal?: AbortSignal
): Promise<Socket> {
  if (signal?.aborted) throw abortError()
  const host = stripIpv6Brackets(targetHost)
  if (isIP(host) === 6 || host.includes(':')) {
    throw new Error(`SOCKS4 does not support IPv6 destinations (${targetHost})`)
  }
  const userId = Buffer.from(proxy.username ?? '', 'utf-8')
  if (userId.length > 255 || userId.includes(0x00)) {
    throw new Error('SOCKS4 user name is invalid')
  }
  const isIpv4 = isIP(host) === 4
  const portBuf = Buffer.alloc(2)
  portBuf.writeUInt16BE(targetPort, 0)

  let requestBuf: Buffer
  if (isIpv4) {
    const parts = host.split('.').map(Number)
    requestBuf = Buffer.concat([
      Buffer.from([0x04, 0x01]),
      portBuf,
      Buffer.from(parts),
      userId,
      Buffer.from([0x00])
    ])
  } else {
    // SOCKS4a: IP is set to 0.0.0.x with non-zero x, followed by host string
    const hostBuf = Buffer.from(host, 'utf-8')
    if (hostBuf.length === 0 || hostBuf.length > 255 || hostBuf.includes(0x00)) {
      throw new Error(`SOCKS4 destination host name is invalid: ${targetHost}`)
    }
    requestBuf = Buffer.concat([
      Buffer.from([0x04, 0x01]),
      portBuf,
      Buffer.from([0x00, 0x00, 0x00, 0x01]),
      userId,
      Buffer.from([0x00]),
      hostBuf,
      Buffer.from([0x00])
    ])
  }

  const proxyHost = stripIpv6Brackets(proxy.host)
  const socket = connectFrom(localAddress, proxyHost, proxy.port, device)

  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      socket.off('connect', onConnect)
      socket.off('error', onError)
      socket.off('timeout', onTimeout)
      socket.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onConnect = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      socket.destroy()
      reject(err)
    }
    const onTimeout = (): void => {
      cleanup()
      socket.destroy()
      reject(new Error(`Connecting to SOCKS4 proxy ${proxy.host}:${proxy.port} timed out`))
    }
    const onClose = (): void => {
      cleanup()
      reject(new Error(`Connection to SOCKS4 proxy ${proxy.host}:${proxy.port} closed`))
    }
    const onAbort = (): void => {
      cleanup()
      socket.destroy()
      reject(abortError())
    }

    if (signal?.aborted) {
      socket.destroy()
      return reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    socket.once('connect', onConnect)
    socket.once('error', onError)
    socket.once('timeout', onTimeout)
    socket.once('close', onClose)
    socket.setTimeout(PROXY_CONNECT_TIMEOUT_MS)
  })

  socket.setTimeout(PROXY_CONNECT_TIMEOUT_MS)

  socket.write(requestBuf)

  const response = await readExactBytes(socket, 8, signal)
  if (response[0] !== 0x00) {
    socket.destroy()
    throw new Error(`Invalid SOCKS4 reply version (${response[0]})`)
  }
  const status = response[1]
  if (status !== 0x5a) {
    socket.destroy()
    const errorMessages: Record<number, string> = {
      0x5b: 'Request rejected or failed',
      0x5c: 'Request failed: client not running identd',
      0x5d: 'Request failed: identd reported different user-id'
    }
    throw new Error(
      `SOCKS4 connection to ${targetHost}:${targetPort} failed: ${errorMessages[status] || `Error code 0x${status.toString(16)}`}`
    )
  }

  socket.setTimeout(0)
  return socket
}

/**
 * Creates an outbound socket connected to `targetHost:targetPort` through the specified `proxy`,
 * bound to the physical network interface owning `localAddress` or `device`. If `secure` is true, performs
 * end-to-end TLS handshake with SNI through the established tunnel.
 */
export async function createProxyConnection(
  localAddress: string | undefined,
  targetHost: string,
  targetPort: number,
  secure: boolean,
  proxy: ProxyConfig,
  device?: string,
  signal?: AbortSignal
): Promise<Socket | TLSSocket> {
  if (signal?.aborted) throw abortError()
  let tunnelSocket: Socket | TLSSocket

  switch (proxy.type) {
    case 'http':
    case 'https':
      tunnelSocket = await connectHttpTunnel(
        localAddress,
        targetHost,
        targetPort,
        proxy,
        device,
        signal
      )
      break
    case 'socks5':
      tunnelSocket = await connectSocks5Tunnel(
        localAddress,
        targetHost,
        targetPort,
        proxy,
        device,
        signal
      )
      break
    case 'socks4':
      tunnelSocket = await connectSocks4Tunnel(
        localAddress,
        targetHost,
        targetPort,
        proxy,
        device,
        signal
      )
      break
    default:
      throw new Error(`Unsupported proxy type: ${String(proxy.type)}`)
  }

  if (secure) {
    const targetName = stripIpv6Brackets(targetHost)
    return new Promise<TLSSocket>((resolve, reject) => {
      let tls: TLSSocket
      try {
        tls = tlsConnect({
          socket: tunnelSocket,
          servername: isIP(targetName) ? undefined : targetName
        })
      } catch (error) {
        tunnelSocket.destroy()
        reject(error)
        return
      }
      const cleanup = (): void => {
        tls.off('secureConnect', onSecure)
        tls.off('error', onError)
        tls.off('timeout', onTimeout)
        tls.off('close', onClose)
        signal?.removeEventListener('abort', onAbort)
      }
      const fail = (error: Error): void => {
        cleanup()
        tls.destroy()
        tunnelSocket.destroy()
        reject(error)
      }
      const onSecure = (): void => {
        cleanup()
        tls.setTimeout(0)
        resolve(tls)
      }
      const onError = (err: Error): void => fail(err)
      const onTimeout = (): void => {
        fail(new Error(`TLS handshake with ${targetHost}:${targetPort} timed out`))
      }
      const onClose = (): void => {
        fail(new Error('Connection closed during TLS handshake'))
      }
      const onAbort = (): void => fail(abortError())

      if (signal?.aborted) return fail(abortError())
      signal?.addEventListener('abort', onAbort, { once: true })

      tls.once('secureConnect', onSecure)
      tls.once('error', onError)
      tls.once('timeout', onTimeout)
      tls.once('close', onClose)
      tls.setTimeout(PROXY_CONNECT_TIMEOUT_MS)
    })
  }

  return tunnelSocket
}
