import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { connect as netConnect, createServer as createTcpServer } from 'node:net'
import { test } from 'node:test'
import { build } from 'esbuild'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const temp = await mkdtemp(join(tmpdir(), 'plexo-telegram-proxy-'))
const stub = join(temp, 'electron.mjs')
await writeFile(
  stub,
  `export const app = { isPackaged: false, getPath: () => ${JSON.stringify(temp)} };
export const safeStorage = { isEncryptionAvailable: () => false, getSelectedStorageBackend: () => 'basic_text' };`
)

const routingOut = join(temp, 'proxyRouting.mjs')
const socketOut = join(temp, 'proxySocket.mjs')
const probeOut = join(temp, 'probe.mjs')

function startEchoServer() {
  return new Promise((resolve) => {
    const server = createTcpServer((socket) => {
      socket.on('data', (chunk) => socket.write(chunk))
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        close: () => new Promise((done) => server.close(() => done()))
      })
    })
  })
}

function startHttpConnectProxy(expectedAuth) {
  let hits = 0
  return new Promise((resolve) => {
    const server = createHttpServer()
    server.on('connect', (req, client, head) => {
      if (expectedAuth && req.headers['proxy-authorization'] !== expectedAuth) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        return
      }
      hits++
      const [host, portStr] = req.url.split(':')
      const target = netConnect(Number(portStr), host, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) target.write(head)
        target.pipe(client)
        client.pipe(target)
      })
      target.on('error', () => client.destroy())
      client.on('error', () => target.destroy())
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        hits: () => hits,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections()
            server.close(() => done())
          })
      })
    })
  })
}

function startSocks5Proxy(expectedUser, expectedPass) {
  let hits = 0
  return new Promise((resolve) => {
    const server = createTcpServer((client) => {
      let stage = 'greeting'
      let buf = Buffer.alloc(0)
      let upstream = null
      const onData = (chunk) => {
        if (stage === 'tunnel') return
        buf = Buffer.concat([buf, chunk])
        if (stage === 'greeting') {
          if (buf.length < 2) return
          const nMethods = buf[1]
          if (buf.length < 2 + nMethods) return
          const methods = buf.subarray(2, 2 + nMethods)
          buf = buf.subarray(2 + nMethods)
          if (expectedUser !== undefined) {
            if (!methods.includes(0x02)) {
              client.end(Buffer.from([0x05, 0xff]))
              return
            }
            client.write(Buffer.from([0x05, 0x02]))
            stage = 'auth'
          } else {
            client.write(Buffer.from([0x05, 0x00]))
            stage = 'request'
          }
        }
        if (stage === 'auth') {
          if (buf.length < 2) return
          const uLen = buf[1]
          if (buf.length < 3 + uLen) return
          const pLen = buf[2 + uLen]
          if (buf.length < 3 + uLen + pLen) return
          const user = buf.subarray(2, 2 + uLen).toString('utf8')
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
          buf = buf.subarray(3 + uLen + pLen)
          if (user !== expectedUser || pass !== expectedPass) {
            client.end(Buffer.from([0x01, 0x01]))
            return
          }
          client.write(Buffer.from([0x01, 0x00]))
          stage = 'request'
        }
        if (stage === 'request') {
          if (buf.length < 4) return
          const atyp = buf[3]
          let host = ''
          let headerLen = 0
          if (atyp === 0x01) {
            if (buf.length < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            headerLen = 8
          } else if (atyp === 0x03) {
            if (buf.length < 5) return
            const len = buf[4]
            if (buf.length < 7 + len) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            headerLen = 5 + len
          } else {
            client.destroy()
            return
          }
          const port = buf.readUInt16BE(headerLen)
          const remainder = buf.subarray(headerLen + 2)
          buf = Buffer.alloc(0)
          stage = 'tunnel'
          hits++
          upstream = netConnect(port, host, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            client.off('data', onData)
            if (remainder.length > 0) upstream.write(remainder)
            upstream.pipe(client)
            client.pipe(upstream)
          })
          upstream.on('error', () => client.destroy())
          client.on('error', () => upstream?.destroy())
        }
      }
      client.on('data', onData)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        hits: () => hits,
        close: () => new Promise((done) => server.close(() => done()))
      })
    })
  })
}

try {
  await Promise.all([
    build({
      entryPoints: ['src/main/telegram/proxyRouting.ts'],
      outfile: routingOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external'
    }),
    build({
      entryPoints: ['src/main/telegram/proxySocket.ts'],
      outfile: socketOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external'
    }),
    build({
      entryPoints: ['src/main/download/probe.ts'],
      outfile: probeOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      alias: { electron: stub }
    })
  ])

  const routing = await import(pathToFileURL(routingOut).href)
  const { TelegramProxySocket } = await import(pathToFileURL(socketOut).href)
  const { probeUrl } = await import(pathToFileURL(probeOut).href)

  await test('orderTelegramProxyCandidates prioritizes preferred, then telegram-named, then socks5', () => {
    const profiles = [
      {
        id: 'p-disabled',
        name: 'telegram disabled',
        type: 'socks5',
        host: '127.0.0.1',
        port: 10808,
        hasPassword: false,
        enabled: false,
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'p-http-generic',
        name: 'office',
        type: 'http',
        host: '127.0.0.1',
        port: 8080,
        hasPassword: false,
        enabled: true,
        createdAt: 2,
        updatedAt: 2
      },
      {
        id: 'p-socks-local',
        name: 'local',
        type: 'socks5',
        host: '127.0.0.1',
        port: 10808,
        hasPassword: false,
        enabled: true,
        createdAt: 3,
        updatedAt: 3
      },
      {
        id: 'p-http-tg',
        name: 'telegram',
        type: 'http',
        host: '127.0.0.1',
        port: 10808,
        hasPassword: false,
        enabled: true,
        createdAt: 4,
        updatedAt: 4
      }
    ]
    assert.deepEqual(
      routing.orderTelegramProxyCandidates(profiles).map((p) => p.id),
      ['p-http-tg', 'p-socks-local', 'p-http-generic']
    )
    assert.deepEqual(
      routing.orderTelegramProxyCandidates(profiles, 'p-socks-local').map((p) => p.id),
      ['p-socks-local', 'p-http-tg', 'p-http-generic']
    )
  })

  await test('connectTelegramWithFallback tries direct first, then falls back and locks working proxy', async () => {
    const profiles = [
      {
        id: 'p-dead',
        name: 'telegram',
        type: 'http',
        host: '127.0.0.1',
        port: 10809,
        hasPassword: false,
        enabled: true,
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'p-live',
        name: 'local',
        type: 'socks5',
        host: '127.0.0.1',
        port: 10808,
        hasPassword: false,
        enabled: true,
        createdAt: 2,
        updatedAt: 2
      }
    ]
    const calls = []
    const res1 = await routing.connectTelegramWithFallback({
      listProfiles: async () => profiles,
      resolveProfile: async (id) => profiles.find((p) => p.id === id),
      tryDirect: async () => {
        calls.push('direct')
        throw new Error('connect ETIMEDOUT 149.154.167.91:80')
      },
      tryProxy: async (profile) => {
        calls.push(`proxy:${profile.id}`)
        if (profile.id === 'p-dead') throw new Error('ECONNREFUSED')
        return `client:${profile.id}`
      }
    })
    assert.deepEqual(calls, ['direct', 'proxy:p-dead', 'proxy:p-live'])
    assert.equal(res1.client, 'client:p-live')
    assert.equal(res1.lockedProxyId, 'p-live')
    assert.equal(res1.route.mode, 'proxy')

    // Subsequent connects reuse the locked proxy without re-probing direct.
    calls.length = 0
    const res2 = await routing.connectTelegramWithFallback({
      activeProxyId: res1.lockedProxyId,
      listProfiles: async () => profiles,
      resolveProfile: async (id) => profiles.find((p) => p.id === id),
      tryDirect: async () => {
        calls.push('direct')
        return 'client:direct'
      },
      tryProxy: async (profile) => {
        calls.push(`proxy:${profile.id}`)
        return `client:${profile.id}`
      }
    })
    assert.deepEqual(calls, ['proxy:p-live'])
    assert.equal(res2.client, 'client:p-live')

    // If direct works initially, no proxy profiles are contacted.
    calls.length = 0
    const res3 = await routing.connectTelegramWithFallback({
      listProfiles: async () => {
        calls.push('list')
        return profiles
      },
      resolveProfile: async (id) => profiles.find((p) => p.id === id),
      tryDirect: async () => {
        calls.push('direct')
        return 'client:direct'
      },
      tryProxy: async () => {
        calls.push('proxy')
        return 'client:proxy'
      }
    })
    assert.deepEqual(calls, ['direct'])
    assert.deepEqual(res3.route, { mode: 'direct' })
    assert.equal(res3.lockedProxyId, undefined)
  })

  await test('TelegramProxySocket tunnels data over HTTP CONNECT and authenticated SOCKS5 without leaking credentials', async () => {
    const echo = await startEchoServer()
    const httpAuth = `Basic ${Buffer.from('tguser:super-secret-pass').toString('base64')}`
    const httpProxy = await startHttpConnectProxy(httpAuth)
    const socksProxy = await startSocks5Proxy('tguser', 'super-secret-pass')
    try {
      const httpSocket = new TelegramProxySocket({
        proxy: {
          enabled: true,
          type: 'http',
          host: '127.0.0.1',
          port: httpProxy.port,
          username: 'tguser',
          password: 'super-secret-pass'
        },
        connectTimeoutMs: 3000
      })
      assert.equal(httpSocket.toString().includes('super-secret-pass'), false)
      await httpSocket.connect(echo.port, '127.0.0.1')
      httpSocket.write(Buffer.from('hello-mtproto-http'))
      const echoedHttp = await httpSocket.readExactly(18)
      assert.equal(echoedHttp.toString('utf8'), 'hello-mtproto-http')
      await httpSocket.close()
      assert.equal(httpProxy.hits(), 1)

      const socksSocket = new TelegramProxySocket({
        proxy: {
          enabled: true,
          type: 'socks5',
          host: '127.0.0.1',
          port: socksProxy.port,
          username: 'tguser',
          password: 'super-secret-pass'
        },
        connectTimeoutMs: 3000
      })
      assert.equal(socksSocket.toString().includes('super-secret-pass'), false)
      await socksSocket.connect(echo.port, '127.0.0.1')
      socksSocket.write(Buffer.from('hello-mtproto-socks5'))
      const echoedSocks = await socksSocket.readExactly(20)
      assert.equal(echoedSocks.toString('utf8'), 'hello-mtproto-socks5')
      await socksSocket.close()
      assert.equal(socksProxy.hits(), 1)
    } finally {
      await Promise.all([echo.close(), httpProxy.close(), socksProxy.close()])
    }
  })

  await test('probeUrl routes HTTP probes through HTTP CONNECT and SOCKS5 proxies', async () => {
    const payload = Buffer.alloc(4096, 0x41)
    const origin = createHttpServer((req, res) => {
      if (req.url === '/missing') {
        res.writeHead(404)
        res.end()
        return
      }
      const range = req.headers.range
      if (range === 'bytes=0-1023') {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-1023/${payload.length}`,
          'Content-Length': '1024',
          'Content-Disposition': 'attachment; filename="sample.bin"'
        })
        res.end(payload.subarray(0, 1024))
        return
      }
      res.writeHead(200, { 'Content-Length': String(payload.length) })
      res.end(payload)
    })
    await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const originPort = origin.address().port
    const httpProxy = await startHttpConnectProxy()
    const socksProxy = await startSocks5Proxy()
    try {
      const url = `http://127.0.0.1:${originPort}/file.bin`
      const viaHttp = await probeUrl(url, undefined, {
        enabled: true,
        type: 'http',
        host: '127.0.0.1',
        port: httpProxy.port
      })
      assert.equal(viaHttp.kind, 'http')
      assert.equal(viaHttp.totalBytes, 4096)
      assert.equal(viaHttp.supportsRanges, true)
      assert.equal(viaHttp.suggestedFileName, 'sample.bin')
      assert.ok(httpProxy.hits() >= 1)

      const viaSocks = await probeUrl(url, undefined, {
        enabled: true,
        type: 'socks5',
        host: '127.0.0.1',
        port: socksProxy.port
      })
      assert.equal(viaSocks.kind, 'http')
      assert.equal(viaSocks.totalBytes, 4096)
      assert.equal(viaSocks.supportsRanges, true)
      assert.ok(socksProxy.hits() >= 1)

      await assert.rejects(
        probeUrl(`http://127.0.0.1:${originPort}/missing`, undefined, {
          enabled: true,
          type: 'socks5',
          host: '127.0.0.1',
          port: socksProxy.port
        }),
        /status 404/
      )
    } finally {
      await Promise.all([
        new Promise((done) => {
          origin.closeAllConnections()
          origin.close(() => done())
        }),
        httpProxy.close(),
        socksProxy.close()
      ])
    }
  })

  await test('TelegramProxySocket aborts in-flight connects via signal and falls back from HTTP CONNECT 403 on port 80 to 443', async () => {
    // 1. Signal abort cancels a stalled connect immediately.
    const blackholeSockets = new Set()
    const blackhole = createTcpServer((socket) => {
      blackholeSockets.add(socket)
      socket.on('close', () => blackholeSockets.delete(socket))
      // Accepts TCP but never replies to HTTP CONNECT
    })
    await new Promise((resolve) => blackhole.listen(0, '127.0.0.1', resolve))
    const blackholePort = blackhole.address().port
    const controller = new AbortController()
    const stalled = new TelegramProxySocket({
      proxy: {
        enabled: true,
        type: 'http',
        host: '127.0.0.1',
        port: blackholePort
      },
      connectTimeoutMs: 10_000,
      signal: controller.signal
    })
    const started = Date.now()
    setTimeout(() => controller.abort(), 80)
    await assert.rejects(stalled.connect(80, '149.154.167.91'))
    assert.ok(Date.now() - started < 2_000, 'abort should cancel connect immediately')
    for (const socket of blackholeSockets) socket.destroy()
    await new Promise((done) => {
      blackhole.close(() => done())
    })

    // 2. Strict HTTP proxy rejecting port 80 with 403 retries port 443.
    const seenTargets = []
    const echo = await startEchoServer()
    const strictProxy = createHttpServer()
    strictProxy.on('connect', (req, client, head) => {
      seenTargets.push(req.url)
      if (req.url.endsWith(':80')) {
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      const target = netConnect(echo.port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) target.write(head)
        target.pipe(client)
        client.pipe(target)
      })
      target.on('error', () => client.destroy())
      client.on('error', () => target.destroy())
    })
    await new Promise((resolve) => strictProxy.listen(0, '127.0.0.1', resolve))
    const strictPort = strictProxy.address().port
    try {
      const sock = new TelegramProxySocket({
        proxy: {
          enabled: true,
          type: 'http',
          host: '127.0.0.1',
          port: strictPort
        },
        connectTimeoutMs: 3000
      })
      await sock.connect(80, '149.154.167.91')
      sock.write(Buffer.from('port443-ok'))
      const reply = await sock.readExactly(10)
      assert.equal(reply.toString('utf8'), 'port443-ok')
      await sock.close()
      assert.deepEqual(seenTargets, ['149.154.167.91:80', '149.154.167.91:443'])
    } finally {
      await Promise.all([
        echo.close(),
        new Promise((done) => {
          strictProxy.closeAllConnections()
          strictProxy.close(() => done())
        })
      ])
    }
  })

  await test('GramJS TelegramClient.connect() returns false on unreachable direct endpoint and does not falsely succeed', async () => {
    const { TelegramClient } = await import('telegram')
    const { StringSession } = await import('telegram/sessions/index.js')
    const { Logger, LogLevel } = await import('telegram/extensions/Logger.js')

    // Reserve and immediately close a local port so direct TCP fails fast with ECONNREFUSED.
    const closedServer = createTcpServer()
    await new Promise((resolve) => closedServer.listen(0, '127.0.0.1', resolve))
    const closedPort = closedServer.address().port
    await new Promise((done) => closedServer.close(() => done()))

    const session = new StringSession('')
    session.setDC(4, '127.0.0.1', closedPort)
    class ClosedPortSocket extends TelegramProxySocket {
      connect(_port, ip) {
        return super.connect(closedPort, ip)
      }
    }
    const abort = new AbortController()
    const client = new TelegramClient(session, 12345, '0123456789abcdef0123456789abcdef', {
      baseLogger: new Logger(LogLevel.NONE),
      connectionRetries: 1,
      retryDelay: 0,
      timeout: 2,
      autoReconnect: false,
      networkSocket: ClosedPortSocket,
      proxy: { connectTimeoutMs: 1_500, signal: abort.signal }
    })
    let capturedError = null
    client.onError = async (err) => {
      capturedError = err
    }
    const connected = await client.connect()
    abort.abort()
    await client.destroy()

    assert.equal(connected, false)
    assert.equal(client.connected, false)
    assert.ok(capturedError instanceof Error)
  })

  await test('connectTelegramWithFallback stops immediately when aborted', async () => {
    const controller = new AbortController()
    let proxyAttempted = false
    await assert.rejects(
      routing.connectTelegramWithFallback({
        signal: controller.signal,
        listProfiles: async () => [
          {
            id: 'p1',
            name: 'telegram',
            type: 'socks5',
            host: '127.0.0.1',
            port: 10808,
            hasPassword: false,
            enabled: true,
            createdAt: 1,
            updatedAt: 1
          }
        ],
        resolveProfile: async () => {
          throw new Error('should not resolve after abort')
        },
        tryDirect: async () => {
          controller.abort()
          throw new Error('direct aborted')
        },
        tryProxy: async () => {
          proxyAttempted = true
          return 'proxy-client'
        }
      }),
      (err) => err?.name === 'AbortError'
    )
    assert.equal(proxyAttempted, false)
  })
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
