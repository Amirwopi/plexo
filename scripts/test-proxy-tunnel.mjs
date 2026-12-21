import assert from 'node:assert/strict'
import http from 'node:http'
import { registerHooks } from 'node:module'
import net from 'node:net'
import tls from 'node:tls'
import { test } from 'node:test'

// proxyTunnel imports deviceBinding extensionless and deviceBinding uses strip-only-incompatible
// TypeScript syntax. Map the extensionless import and replace the interface-binding factory with a
// plain TCP connect for these local protocol tests.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-zA-Z0-9]+$/.test(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('/src/main/network/deviceBinding.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: [
          "import { connect } from 'node:net'",
          'export function connectFrom(localAddress, host, port) {',
          '  return connect({ host, port, ...(localAddress ? { localAddress } : {}) })',
          '}',
          ''
        ].join('\n')
      }
    }
    return nextLoad(url, context)
  }
})

// The test TLS servers use a throwaway self-signed certificate generated for localhost only.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

const { createProxyConnection } = await import('../src/main/network/proxyTunnel.ts')

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIC9DCCAdygAwIBAgIUH9I/cEjXEjjOLlZ7U31ymM5bLkQwDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQcGxleG8tbG9jYWwtdGVzdDAeFw0yMDAxMDEwMDAwMDBa
Fw00NTAxMDEwMDAwMDBaMBsxGTAXBgNVBAMMEHBsZXhvLWxvY2FsLXRlc3QwggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCVUxF28MwYsXlJgRkxUqrGyNgM
iiwZGd6BWei2Nr4W2hWAFwyCh4PUd3q9yjf9ywRdZ0JWw2mZlN/zIX4PfiNPY2+g
VsuzL1vBqnrxrvoGl/aeEdDUVDbVqM0RCLbKV6dHY0G0wLwxcPxuK0SLfal/QJKz
gBDkxo8R588d94LQeZOvpjxkc5YVR4CrcPKM8mixf2h0xjlelq1fC1pkr+YquJXj
HXyVsrGv8bxFe/RwlY1KOY0ff/pltrd4yNeHlNy47WyAlUuxjKvUB70+uK9FbiOY
GGiH2fE+el7VGiY+0iYh6PvJjl2J72gqUhVo1YsLxkqlQpAX5kgcYiu18hmdAgMB
AAGjMDAuMCwGA1UdEQQlMCOCCWxvY2FsaG9zdIcEfwAAAYcQAAAAAAAAAAAAAAAA
AAAAATANBgkqhkiG9w0BAQsFAAOCAQEAAH+LKKxhYBxLDZUTcpTKhdhz5o+X+vtB
gf5C1AqesTG10bV16lycpOF0bvnSrn+ND1BnbVHApfkQ+UtTZnZuZ5oYlC/y9J1X
Xzu2YnKKTDt+m9CfkuW0ZaoFMVbqn8F7MZZyFYj/xGlM+aU6U25NjCp5DAEOW+2O
WPCVJW76xgHvKQWYe0JWwMi/yHo/tvjsoag9tzS+56N/WhDNXpWdAbarv6LJ1+QC
ZUKelJxwOWwOTrq5pon9Vi8l0QJsv6080g3N0ZpIx2e1XweqlyMFpN+IgPf2yKVQ
nUYvYyHLJrFN5QElSnDG2Gns8lNpK6Qxv1CL9wk768d/EAnixFMHzA==
-----END CERTIFICATE-----
`

const TEST_KEY = `-----BEGIN RSA PRIVATE KEY-----
MIIEogIBAAKCAQEAlVMRdvDMGLF5SYEZMVKqxsjYDIosGRnegVnotja+FtoVgBcM
goeD1Hd6vco3/csEXWdCVsNpmZTf8yF+D34jT2NvoFbLsy9bwap68a76Bpf2nhHQ
1FQ21ajNEQi2ylenR2NBtMC8MXD8bitEi32pf0CSs4AQ5MaPEefPHfeC0HmTr6Y8
ZHOWFUeAq3DyjPJosX9odMY5XpatXwtaZK/mKriV4x18lbKxr/G8RXv0cJWNSjmN
H3/6Zba3eMjXh5TcuO1sgJVLsYyr1Ae9PrivRW4jmBhoh9nxPnpe1RomPtImIej7
yY5die9oKlIVaNWLC8ZKpUKQF+ZIHGIrtfIZnQIDAQABAoIBAA/vF4W+37SB2Zyl
lTvdY6JHI8DAzMBX8ZWRc8Lf2AxltJYgv4G9NqzJHBSc+7kN/Rb/cgWCoCXWjEgs
KoC6N8fcpzhvkph6BPtHNwvLnVvvQs5uvb8uhlRpyQoYiTLRxCSau5PvXhWThig2
Xz/YRqowyIa1c3gKFRG2z/PVacTXjo3R7SQKGwLUWGLHXeez3WZHRtEXYG3ufzoT
RD/B75utbmaeX6/hySWD2zmxsm1eDRUHP7slLzD+T7SgjLW3xH4UQ4RNk4v5LgLO
qCUza/yE18+8L6WgZxzg7SeaN2Mfm983B2oW1eHHkK5yQAcO9dk68NPGCai5Hi3A
kgyxLFECgYEAzEKagkq6iv7eV1GMhtNCZmiS5Z9MrXYdhf2lwJKFILKn7xLa2bqP
AkA34qcZKAgUJfzA5AEWGRrVWec1Fdr3QizpF2SgObQT/OwjH7j9aHeJfxyRINyN
lb00CD5q8bprpVGrEayxxdjuRIomgMTPdzhj/wBgb532f2k/C6JAgy0CgYEAuyYe
+XDGFSXKdqaer/neF9KavxforwxldB+yez6LLhrtS7mZjooAZ46olyE/qST53Byd
3vr2jCEtD5k8qCP0U5TNZDKowoiM5l2RgGEmWoKQD0n43/zIdGMjB6LQqgDRUmAH
DflOsl+e16XiJgNWxW9BBJLLnb6ABKE1hwYTtjECgYA5pyr5T6JrjRiwyMHDZGm/
ghDEYzw/UbFvmnJocnLFEeg4oLfI8NFgr0OW49dD51PYjQjc0jmsiFhj8dCYBJ/5
u7dm9O4Mm3lw0C3xzEMqc2MJz8Re5CHKfAbttMB2zkmH9g81A+uBjoNiMSRBAEwW
uIHw/eg6WPm0aL50yC0xWQKBgCPTnmZeIm11+JZSO1qw2MVyudEPQKoSE3Hxh3d0
d6xx1y+B7lWNMZqhgsC7yrYUsAhlKgu/u2cECt5LlYMSrvk5KUCfOhNTlLWc//e1
oWP+Tpm+rXgjqjQtrk0N7Cg/U9MTMwaHzXr0NzJNPUfNp9TQAYBgob4m89bvDZI1
pZxhAoGAN95euronGiJ/L02Zps6zTBYBFmfJkIJ0y/ayzhYyhmUWmdTzxGdbeVU+
lH7uLLU64KPeqHtD8KXevnNVynk5yqgp6JlJBLiFr4Nd6MdCCLSfINVhyJhSqc8q
5dZ+K1K+chUCeh1gxzhYCUTTjuAG6YHuPmb8wzH5JjO1jykcnKo=
-----END RSA PRIVATE KEY-----
`

const DELIMITER = Buffer.from('\r\n\r\n')
const NO_DESTROY = () => {}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class SocketReader {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.pending = []
    this.ended = false
    this.error = null
    this.onData = (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.flush()
    }
    this.onEnd = () => {
      this.ended = true
      this.flush()
    }
    this.onClose = () => {
      this.ended = true
      this.flush()
    }
    this.onError = (error) => {
      this.error = error
      this.ended = true
      this.flush()
    }
    socket.on('data', this.onData)
    socket.on('end', this.onEnd)
    socket.on('close', this.onClose)
    socket.on('error', this.onError)
  }
  detach() {
    this.socket.off('data', this.onData)
    this.socket.off('end', this.onEnd)
    this.socket.off('close', this.onClose)
    this.socket.off('error', this.onError)
  }
  flush() {
    while (this.pending.length > 0) {
      const waiter = this.pending[0]
      let outcome
      try {
        outcome = waiter.check(this)
      } catch (error) {
        outcome = { error }
      }
      if (outcome === undefined) return
      this.pending.shift()
      clearTimeout(waiter.timer)
      if (outcome.error) waiter.reject(outcome.error)
      else waiter.resolve(outcome.value)
    }
  }
  wait(check, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        check,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pending = this.pending.filter((entry) => entry !== waiter)
          reject(new Error('Timed out reading from mock socket'))
        }, timeoutMs)
      }
      this.pending.push(waiter)
      this.flush()
    })
  }
  readExact(length, timeoutMs) {
    return this.wait((reader) => {
      if (reader.buffer.length >= length) {
        const value = Buffer.from(reader.buffer.subarray(0, length))
        reader.buffer = reader.buffer.subarray(length)
        return { value }
      }
      if (reader.error) return { error: reader.error }
      if (reader.ended) return { error: new Error('Mock socket closed early') }
      return undefined
    }, timeoutMs)
  }
  readUntil(delimiter, timeoutMs) {
    return this.wait((reader) => {
      const index = reader.buffer.indexOf(delimiter)
      if (index !== -1) {
        const value = Buffer.from(reader.buffer.subarray(0, index))
        reader.buffer = reader.buffer.subarray(index + delimiter.length)
        return { value }
      }
      if (reader.error) return { error: reader.error }
      if (reader.ended) return { error: new Error('Mock socket closed early') }
      return undefined
    }, timeoutMs)
  }
}

async function startTcpServer(onConnection, { secure = false } = {}) {
  const sockets = new Set()
  const handle = (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', NO_DESTROY)
    try {
      const result = onConnection(socket)
      if (result && typeof result.then === 'function') {
        result.catch(() => socket.destroy())
      }
    } catch {
      socket.destroy()
    }
  }
  const server = secure
    ? tls.createServer({ key: TEST_KEY, cert: TEST_CERT }, handle)
    : net.createServer(handle)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    port: address.port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
}

async function startHttpOrigin() {
  const server = http.createServer((request, response) => {
    const body = `origin:${request.url}`
    response.writeHead(200, {
      'Content-Type': 'text/plain',
      'Content-Length': Buffer.byteLength(body)
    })
    response.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
}

function waitForClose(socket, timeoutMs = 3000) {
  if (socket.destroyed) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('close', onClose)
      reject(new Error('Timed out waiting for mock socket to close'))
    }, timeoutMs)
    const onClose = () => {
      clearTimeout(timer)
      resolve()
    }
    socket.once('close', onClose)
  })
}

function track(t, socket) {
  socket.on('error', NO_DESTROY)
  t.after(() => socket.destroy())
  return socket
}

function connectThrough(proxy, targetHost, targetPort, { secure = false, signal } = {}) {
  return createProxyConnection(undefined, targetHost, targetPort, secure, proxy, undefined, signal)
}

function parseHeaders(text) {
  const [firstLine, ...lines] = text.split('\r\n')
  const headers = new Map()
  for (const line of lines) {
    const index = line.indexOf(':')
    if (index === -1) continue
    headers.set(line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim())
  }
  return { firstLine, headers }
}

async function readSocks4Request(reader) {
  const head = await reader.readExact(8)
  const userId = (await reader.readUntil(Buffer.from([0]))).toString('utf8')
  let host = null
  if (head[4] === 0 && head[5] === 0 && head[6] === 0 && head[7] !== 0) {
    host = (await reader.readUntil(Buffer.from([0]))).toString('utf8')
  }
  return {
    vn: head[0],
    cd: head[1],
    port: head.readUInt16BE(2),
    ip: [...head.subarray(4, 8)].join('.'),
    userId,
    host
  }
}

function socks4Reply(status) {
  const reply = Buffer.alloc(8)
  reply[1] = status
  reply.set([127, 0, 0, 1], 4)
  return reply
}

async function readSocks5Greeting(reader) {
  const head = await reader.readExact(2)
  const methods = await reader.readExact(head[1])
  return { version: head[0], methods: [...methods] }
}

async function readSocks5Auth(reader) {
  const head = await reader.readExact(2)
  const username = await reader.readExact(head[1])
  const passwordLength = (await reader.readExact(1))[0]
  const password = await reader.readExact(passwordLength)
  return { version: head[0], username, password }
}

async function readSocks5ConnectRequest(reader) {
  const head = await reader.readExact(4)
  let host
  if (head[3] === 0x01) {
    host = [...(await reader.readExact(4))].join('.')
  } else if (head[3] === 0x03) {
    const length = (await reader.readExact(1))[0]
    host = (await reader.readExact(length)).toString('utf8')
  } else if (head[3] === 0x04) {
    host = await reader.readExact(16)
  } else {
    host = null
  }
  const portBuffer = await reader.readExact(2)
  return {
    version: head[0],
    command: head[1],
    reserved: head[2],
    atyp: head[3],
    host,
    port: portBuffer.readUInt16BE(0)
  }
}

function socks5Reply(rep, atyp = 0x01, address = Buffer.from([127, 0, 0, 1]), port = 0x1f90) {
  const portBuffer = Buffer.alloc(2)
  portBuffer.writeUInt16BE(port, 0)
  return Buffer.concat([Buffer.from([0x05, rep, 0x00, atyp]), address, portBuffer])
}

function domainAddress(host) {
  const buffer = Buffer.from(host, 'utf8')
  return Buffer.concat([Buffer.from([buffer.length]), buffer])
}

async function flushImmediate() {
  await new Promise((resolve) => setImmediate(resolve))
}

// ---------------------------------------------------------------------------
// HTTP / HTTPS CONNECT
// ---------------------------------------------------------------------------

test(
  'HTTP CONNECT establishes a tunnel and preserves coalesced data',
  { timeout: 10000 },
  async (t) => {
    let requestHead = ''
    const server = await startTcpServer(async (socket) => {
      const reader = new SocketReader(socket)
      requestHead = (await reader.readUntil(DELIMITER)).toString('utf8')
      socket.write(
        Buffer.concat([
          Buffer.from('HTTP/1.1 200 Connection Established\r\nProxy-Agent: mock\r\n\r\n'),
          Buffer.from('HELLO')
        ])
      )
      socket.on('data', (chunk) => socket.write(chunk))
    })
    t.after(server.close)

    const tunnel = await connectThrough(
      { enabled: true, type: 'http', host: '127.0.0.1', port: server.port },
      '127.0.0.1',
      4321
    )
    track(t, tunnel)
    const { firstLine, headers } = parseHeaders(requestHead)
    assert.equal(firstLine, 'CONNECT 127.0.0.1:4321 HTTP/1.1')
    assert.equal(headers.get('host'), '127.0.0.1:4321')
    assert.equal(headers.get('proxy-authorization'), undefined)
    assert.equal(tunnel.timeout, 0)

    const reader = new SocketReader(tunnel)
    assert.equal((await reader.readExact(5)).toString('utf8'), 'HELLO')
    tunnel.write('ping')
    assert.equal((await reader.readExact(4)).toString('utf8'), 'ping')
  }
)

test(
  'HTTP CONNECT accepts response headers fragmented across reads',
  { timeout: 10000 },
  async (t) => {
    const server = await startTcpServer(async (socket) => {
      const reader = new SocketReader(socket)
      await reader.readUntil(DELIMITER)
      const response = Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n')
      for (const byte of response) {
        socket.write(Buffer.from([byte]))
        await flushImmediate()
      }
      socket.write('FRAG')
    })
    t.after(server.close)

    const tunnel = await connectThrough(
      { enabled: true, type: 'http', host: '127.0.0.1', port: server.port },
      'example.test',
      80
    )
    track(t, tunnel)
    const reader = new SocketReader(tunnel)
    assert.equal((await reader.readExact(4)).toString('utf8'), 'FRAG')
  }
)

test('HTTP CONNECT sends Basic auth, including for a username with an empty password', async (t) => {
  const cases = [
    {
      label: 'password present',
      password: 's3cret',
      encoded: Buffer.from('alice:s3cret').toString('base64')
    },
    { label: 'empty password', password: '', encoded: Buffer.from('alice:').toString('base64') },
    {
      label: 'password omitted',
      password: undefined,
      encoded: Buffer.from('alice:').toString('base64')
    }
  ]
  for (const { label, password, encoded } of cases) {
    await t.test(label, async (st) => {
      let authorization = null
      const server = await startTcpServer(async (socket) => {
        const reader = new SocketReader(socket)
        const head = (await reader.readUntil(DELIMITER)).toString('utf8')
        authorization = parseHeaders(head).headers.get('proxy-authorization') ?? null
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      })
      st.after(server.close)
      const proxy = {
        enabled: true,
        type: 'http',
        host: '127.0.0.1',
        port: server.port,
        username: 'alice',
        ...(password !== undefined ? { password } : {})
      }
      const tunnel = await connectThrough(proxy, 'example.test', 443)
      track(st, tunnel)
      assert.equal(authorization, `Basic ${encoded}`)
    })
  }
})

test('HTTP CONNECT surfaces 407 and other non-2xx responses and closes the socket', async (t) => {
  const cases = [
    {
      label: '407 authentication required',
      response:
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n',
      pattern: /Proxy authentication required \(HTTP 407\) on 127\.0\.0\.1:\d+/
    },
    {
      label: '502 gateway failure',
      response: 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n',
      pattern: /Proxy CONNECT failed: HTTP\/1\.1 502 Bad Gateway/
    },
    {
      label: '302 redirect is not a tunnel',
      response: 'HTTP/1.1 302 Found\r\nLocation: http://example.test/\r\n\r\n',
      pattern: /Proxy CONNECT failed: HTTP\/1\.1 302 Found/
    }
  ]
  for (const { label, response, pattern } of cases) {
    await t.test(label, async (st) => {
      const closed = deferred()
      const server = await startTcpServer(async (socket) => {
        socket.once('close', () => closed.resolve())
        const reader = new SocketReader(socket)
        await reader.readUntil(DELIMITER)
        socket.write(response)
      })
      st.after(server.close)
      await assert.rejects(
        connectThrough(
          { enabled: true, type: 'http', host: '127.0.0.1', port: server.port },
          'example.test',
          80
        ),
        pattern
      )
      await closed.promise
    })
  }
})

test('HTTP CONNECT rejects malformed, truncated, and oversized responses', async (t) => {
  const cases = [
    {
      label: 'malformed status line',
      send: (socket) => socket.write('NOT-HTTP\r\n\r\n'),
      pattern: /Proxy CONNECT failed: malformed response status line/
    },
    {
      label: 'truncated before delimiter',
      send: (socket) => socket.end('HTTP/1.1 200 Connection Established\r\n'),
      pattern: /Proxy connection closed while reading response headers/
    },
    {
      label: 'oversized headers',
      send: (socket) => socket.write(`HTTP/1.1 200 OK\r\nX-Fill: ${'a'.repeat(20_000)}`),
      pattern: /Proxy CONNECT failed: response headers too large/
    }
  ]
  for (const { label, send, pattern } of cases) {
    await t.test(label, async (st) => {
      const closed = deferred()
      const server = await startTcpServer(async (socket) => {
        socket.once('close', () => closed.resolve())
        const reader = new SocketReader(socket)
        await reader.readUntil(DELIMITER)
        send(socket)
      })
      st.after(server.close)
      await assert.rejects(
        connectThrough(
          { enabled: true, type: 'http', host: '127.0.0.1', port: server.port },
          'example.test',
          80
        ),
        pattern
      )
      await closed.promise
    })
  }
})

test('HTTP CONNECT brackets IPv6 authorities and accepts bracketed targets', async (t) => {
  const cases = [
    { target: '2001:db8::1', expected: '[2001:db8::1]' },
    { target: '[2001:db8::1]', expected: '[2001:db8::1]' },
    { target: '::1', expected: '[::1]' }
  ]
  for (const { target, expected } of cases) {
    await t.test(target, async (st) => {
      let requestHead = ''
      const server = await startTcpServer(async (socket) => {
        const reader = new SocketReader(socket)
        requestHead = (await reader.readUntil(DELIMITER)).toString('utf8')
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      })
      st.after(server.close)
      const tunnel = await connectThrough(
        { enabled: true, type: 'http', host: '127.0.0.1', port: server.port },
        target,
        8443
      )
      track(st, tunnel)
      const { firstLine, headers } = parseHeaders(requestHead)
      assert.equal(firstLine, `CONNECT ${expected}:8443 HTTP/1.1`)
      assert.equal(headers.get('host'), `${expected}:8443`)
    })
  }
})

test(
  'HTTPS CONNECT proxy wraps the proxy leg in TLS and supports auth',
  { timeout: 10000 },
  async (t) => {
    let requestHead = ''
    const server = await startTcpServer(
      async (socket) => {
        const reader = new SocketReader(socket)
        requestHead = (await reader.readUntil(DELIMITER)).toString('utf8')
        socket.write(
          Buffer.concat([
            Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n'),
            Buffer.from('TLS')
          ])
        )
        socket.on('data', (chunk) => socket.write(chunk))
      },
      { secure: true }
    )
    t.after(server.close)

    const tunnel = await connectThrough(
      {
        enabled: true,
        type: 'https',
        host: '127.0.0.1',
        port: server.port,
        username: 'user',
        password: 'pass'
      },
      '127.0.0.1',
      80
    )
    track(t, tunnel)
    assert.ok(tunnel instanceof tls.TLSSocket)
    assert.equal(tunnel.timeout, 0)
    const { firstLine, headers } = parseHeaders(requestHead)
    assert.equal(firstLine, 'CONNECT 127.0.0.1:80 HTTP/1.1')
    assert.equal(
      headers.get('proxy-authorization'),
      `Basic ${Buffer.from('user:pass').toString('base64')}`
    )
    const reader = new SocketReader(tunnel)
    assert.equal((await reader.readExact(3)).toString('utf8'), 'TLS')
    tunnel.write('echo')
    assert.equal((await reader.readExact(4)).toString('utf8'), 'echo')
  }
)

test('HTTPS proxy TLS handshake can be aborted', { timeout: 10000 }, async (t) => {
  const accepted = deferred()
  const closed = deferred()
  const server = await startTcpServer(async (socket) => {
    socket.once('close', () => closed.resolve())
    const reader = new SocketReader(socket)
    await reader.readExact(1) // TLS ClientHello
    accepted.resolve()
  })
  t.after(server.close)

  const controller = new AbortController()
  const pending = connectThrough(
    { enabled: true, type: 'https', host: '127.0.0.1', port: server.port },
    '127.0.0.1',
    443,
    { signal: controller.signal }
  )
  await accepted.promise
  controller.abort()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  await closed.promise
})

// ---------------------------------------------------------------------------
// SOCKS4 / SOCKS4a
// ---------------------------------------------------------------------------

test('SOCKS4 connects to an IPv4 target with a user id', { timeout: 10000 }, async (t) => {
  let request
  const server = await startTcpServer(async (socket) => {
    const reader = new SocketReader(socket)
    request = await readSocks4Request(reader)
    socket.write(
      Buffer.concat([Buffer.from([0x00, 0x5a, 0x04, 0x38, 127, 0, 0, 1]), Buffer.from('BOOT')])
    )
    socket.on('data', (chunk) => socket.write(chunk))
  })
  t.after(server.close)

  const tunnel = await connectThrough(
    { enabled: true, type: 'socks4', host: '127.0.0.1', port: server.port, username: 'neo' },
    '203.0.113.7',
    8080
  )
  track(t, tunnel)
  assert.deepEqual(request, {
    vn: 4,
    cd: 1,
    port: 8080,
    ip: '203.0.113.7',
    userId: 'neo',
    host: null
  })
  assert.equal(tunnel.timeout, 0)
  const reader = new SocketReader(tunnel)
  assert.equal((await reader.readExact(4)).toString('utf8'), 'BOOT')
  tunnel.write('ping')
  assert.equal((await reader.readExact(4)).toString('utf8'), 'ping')
})

test(
  'SOCKS4a connects to a domain target and accepts a split reply',
  { timeout: 10000 },
  async (t) => {
    let request
    const server = await startTcpServer(async (socket) => {
      const reader = new SocketReader(socket)
      request = await readSocks4Request(reader)
      const reply = socks4Reply(0x5a)
      socket.write(reply.subarray(0, 5))
      await flushImmediate()
      socket.write(reply.subarray(5))
      socket.write('DOM')
    })
    t.after(server.close)

    const tunnel = await connectThrough(
      { enabled: true, type: 'socks4', host: '127.0.0.1', port: server.port, username: 'neo' },
      'example.test',
      443
    )
    track(t, tunnel)
    assert.deepEqual(request, {
      vn: 4,
      cd: 1,
      port: 443,
      ip: '0.0.0.1',
      userId: 'neo',
      host: 'example.test'
    })
    const reader = new SocketReader(tunnel)
    assert.equal((await reader.readExact(3)).toString('utf8'), 'DOM')
  }
)

test('SOCKS4 rejects failed, malformed, and truncated replies', async (t) => {
  const cases = [
    {
      label: 'request rejected',
      send: (socket) => socket.write(socks4Reply(0x5b)),
      pattern: /SOCKS4 connection to example\.test:80 failed: Request rejected or failed/
    },
    {
      label: 'identd unavailable',
      send: (socket) => socket.write(socks4Reply(0x5c)),
      pattern:
        /SOCKS4 connection to example\.test:80 failed: Request failed: client not running identd/
    },
    {
      label: 'invalid reply version',
      send: (socket) => socket.write(Buffer.from([0x04, 0x5a, 0, 0, 127, 0, 0, 1])),
      pattern: /Invalid SOCKS4 reply version \(4\)/
    },
    {
      label: 'truncated reply',
      send: (socket) => socket.end(Buffer.from([0x00, 0x5a, 0x00, 0x00])),
      pattern: /Proxy connection closed unexpectedly/
    }
  ]
  for (const { label, send, pattern } of cases) {
    await t.test(label, async (st) => {
      const closed = deferred()
      const server = await startTcpServer(async (socket) => {
        socket.once('close', () => closed.resolve())
        const reader = new SocketReader(socket)
        await readSocks4Request(reader)
        send(socket)
      })
      st.after(server.close)
      await assert.rejects(
        connectThrough(
          { enabled: true, type: 'socks4', host: '127.0.0.1', port: server.port },
          'example.test',
          80
        ),
        pattern
      )
      await closed.promise
    })
  }
})

test('SOCKS4 rejects IPv6 destinations before connecting', { timeout: 10000 }, async (t) => {
  let connections = 0
  const server = await startTcpServer(() => {
    connections++
  })
  t.after(server.close)
  for (const target of ['::1', '[2001:db8::1]']) {
    await assert.rejects(
      connectThrough(
        { enabled: true, type: 'socks4', host: '127.0.0.1', port: server.port },
        target,
        80
      ),
      /SOCKS4 does not support IPv6 destinations/
    )
  }
  assert.equal(connections, 0)
})

// ---------------------------------------------------------------------------
// SOCKS5
// ---------------------------------------------------------------------------

test(
  'SOCKS5 no-auth connects to an IPv4 target and preserves coalesced data',
  { timeout: 10000 },
  async (t) => {
    let greeting
    let request
    const server = await startTcpServer(async (socket) => {
      const reader = new SocketReader(socket)
      greeting = await readSocks5Greeting(reader)
      socket.write(Buffer.from([0x05, 0x00]))
      request = await readSocks5ConnectRequest(reader)
      socket.write(Buffer.concat([socks5Reply(0x00), Buffer.from('HI')]))
      socket.on('data', (chunk) => socket.write(chunk))
    })
    t.after(server.close)

    const tunnel = await connectThrough(
      { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
      '203.0.113.9',
      9000
    )
    track(t, tunnel)
    assert.deepEqual(greeting, { version: 5, methods: [0] })
    assert.deepEqual(request, {
      version: 5,
      command: 1,
      reserved: 0,
      atyp: 1,
      host: '203.0.113.9',
      port: 9000
    })
    assert.equal(tunnel.timeout, 0)
    const reader = new SocketReader(tunnel)
    assert.equal((await reader.readExact(2)).toString('utf8'), 'HI')
    tunnel.write('abc')
    assert.equal((await reader.readExact(3)).toString('utf8'), 'abc')
  }
)

test('SOCKS5 RFC 1929 auth works with a password, an empty password, and no password', async (t) => {
  const cases = [
    { label: 'password', password: 's3cret', expected: 's3cret' },
    { label: 'empty password', password: '', expected: '' },
    { label: 'omitted password', password: undefined, expected: '' }
  ]
  for (const { label, password, expected } of cases) {
    await t.test(label, async (st) => {
      let greeting
      let auth
      let request
      const server = await startTcpServer(async (socket) => {
        const reader = new SocketReader(socket)
        greeting = await readSocks5Greeting(reader)
        socket.write(Buffer.from([0x05, 0x02]))
        auth = await readSocks5Auth(reader)
        socket.write(Buffer.from([0x01, 0x00]))
        request = await readSocks5ConnectRequest(reader)
        socket.write(Buffer.concat([socks5Reply(0x00), Buffer.from('AUTH')]))
      })
      st.after(server.close)
      const proxy = {
        enabled: true,
        type: 'socks5',
        host: '127.0.0.1',
        port: server.port,
        username: 'alice',
        ...(password !== undefined ? { password } : {})
      }
      const tunnel = await connectThrough(proxy, 'example.test', 443)
      track(st, tunnel)
      assert.deepEqual(greeting, { version: 5, methods: [0, 2] })
      assert.equal(auth.version, 1)
      assert.equal(auth.username.toString('utf8'), 'alice')
      assert.equal(auth.password.toString('utf8'), expected)
      assert.equal(request.atyp, 3)
      assert.equal(request.host, 'example.test')
      assert.equal(request.port, 443)
      const reader = new SocketReader(tunnel)
      assert.equal((await reader.readExact(4)).toString('utf8'), 'AUTH')
    })
  }
})

test('SOCKS5 continues without auth when the proxy chooses the offered no-auth method', async (t) => {
  let greeting
  let request
  const server = await startTcpServer(async (socket) => {
    const reader = new SocketReader(socket)
    greeting = await readSocks5Greeting(reader)
    socket.write(Buffer.from([0x05, 0x00]))
    request = await readSocks5ConnectRequest(reader)
    socket.write(socks5Reply(0x00))
  })
  t.after(server.close)

  const tunnel = await connectThrough(
    {
      enabled: true,
      type: 'socks5',
      host: '127.0.0.1',
      port: server.port,
      username: 'alice',
      password: 's3cret'
    },
    '203.0.113.1',
    80
  )
  track(t, tunnel)
  assert.deepEqual(greeting, { version: 5, methods: [0, 2] })
  assert.deepEqual(request, {
    version: 5,
    command: 1,
    reserved: 0,
    atyp: 1,
    host: '203.0.113.1',
    port: 80
  })
})

test('SOCKS5 rejects failed auth and invalid auth reply versions', async (t) => {
  const cases = [
    {
      label: 'bad credentials',
      authReply: Buffer.from([0x01, 0x01]),
      pattern: /SOCKS5 authentication failed on 127\.0\.0\.1:\d+/
    },
    {
      label: 'invalid auth reply version',
      authReply: Buffer.from([0x05, 0x00]),
      pattern: /Invalid SOCKS5 authentication version response \(5\)/
    }
  ]
  for (const { label, authReply, pattern } of cases) {
    await t.test(label, async (st) => {
      const closed = deferred()
      const server = await startTcpServer(async (socket) => {
        socket.once('close', () => closed.resolve())
        const reader = new SocketReader(socket)
        await readSocks5Greeting(reader)
        socket.write(Buffer.from([0x05, 0x02]))
        await readSocks5Auth(reader)
        socket.write(authReply)
      })
      st.after(server.close)
      await assert.rejects(
        connectThrough(
          {
            enabled: true,
            type: 'socks5',
            host: '127.0.0.1',
            port: server.port,
            username: 'alice',
            password: 'wrong'
          },
          'example.test',
          443
        ),
        pattern
      )
      await closed.promise
    })
  }
})

test('SOCKS5 rejects unoffered, unsupported, and absent auth methods and bad versions', async (t) => {
  const cases = [
    {
      label: 'no acceptable methods',
      reply: [0x05, 0xff],
      pattern: /rejected authentication methods/,
      withAuth: false
    },
    {
      label: 'unoffered GSSAPI method',
      reply: [0x05, 0x01],
      pattern: /unsupported authentication method \(0x01\)/,
      withAuth: false
    },
    {
      label: 'unoffered user/password method',
      reply: [0x05, 0x02],
      pattern: /unsupported authentication method \(0x02\)/,
      withAuth: false
    },
    {
      label: 'unoffered method with credentials',
      reply: [0x05, 0x03],
      pattern: /unsupported authentication method \(0x03\)/,
      withAuth: true
    },
    {
      label: 'invalid version',
      reply: [0x04, 0x00],
      pattern: /Invalid SOCKS5 version response \(4\)/,
      withAuth: false
    }
  ]
  for (const { label, reply, pattern, withAuth } of cases) {
    await t.test(label, async (st) => {
      const closed = deferred()
      let greeting
      const server = await startTcpServer(async (socket) => {
        socket.once('close', () => closed.resolve())
        const reader = new SocketReader(socket)
        greeting = await readSocks5Greeting(reader)
        socket.write(Buffer.from(reply))
      })
      st.after(server.close)
      const proxy = {
        enabled: true,
        type: 'socks5',
        host: '127.0.0.1',
        port: server.port,
        ...(withAuth ? { username: 'alice', password: 's3cret' } : {})
      }
      await assert.rejects(connectThrough(proxy, 'example.test', 443), pattern)
      assert.deepEqual(
        greeting,
        withAuth ? { version: 5, methods: [0, 2] } : { version: 5, methods: [0] }
      )
      await closed.promise
    })
  }
})

test('SOCKS5 reports connect reply failures', async (t) => {
  const cases = [
    { rep: 0x05, pattern: /Connection refused/ },
    { rep: 0x02, pattern: /Connection not allowed by ruleset/ },
    { rep: 0x7f, pattern: /Error code 0x7f/ }
  ]
  for (const { rep, pattern } of cases) {
    await t.test(`reply 0x${rep.toString(16)}`, async (st) => {
      const closed = deferred()
      const server = await startTcpServer(async (socket) => {
        socket.once('close', () => closed.resolve())
        const reader = new SocketReader(socket)
        await readSocks5Greeting(reader)
        socket.write(Buffer.from([0x05, 0x00]))
        await readSocks5ConnectRequest(reader)
        socket.write(socks5Reply(rep))
      })
      st.after(server.close)
      await assert.rejects(
        connectThrough(
          { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
          'example.test',
          80
        ),
        new RegExp(`SOCKS5 connection to example\\.test:80 failed: ${pattern.source}`)
      )
      await closed.promise
    })
  }
})

test('SOCKS5 encodes IPv6 targets as ATYP 4 and consumes IPv6 bound addresses', async (t) => {
  const cases = [
    {
      target: '::1',
      bytes: Buffer.from('00000000000000000000000000000001', 'hex')
    },
    {
      target: '2001:db8::1',
      bytes: Buffer.from('20010db8000000000000000000000001', 'hex')
    },
    {
      target: '2001:0db8:0000:0000:0000:0000:0000:0001',
      bytes: Buffer.from('20010db8000000000000000000000001', 'hex')
    },
    {
      target: '::ffff:192.0.2.1',
      bytes: Buffer.from('00000000000000000000ffffc0000201', 'hex')
    },
    {
      target: '[2001:db8:0:0:0:0:0:1]',
      bytes: Buffer.from('20010db8000000000000000000000001', 'hex')
    }
  ]
  for (const { target, bytes } of cases) {
    await t.test(target, async (st) => {
      let request
      const server = await startTcpServer(async (socket) => {
        const reader = new SocketReader(socket)
        await readSocks5Greeting(reader)
        socket.write(Buffer.from([0x05, 0x00]))
        request = await readSocks5ConnectRequest(reader)
        socket.write(
          Buffer.concat([
            socks5Reply(0x00, 0x04, Buffer.alloc(16, 0xab), 0x0102),
            Buffer.from('V6')
          ])
        )
      })
      st.after(server.close)
      const tunnel = await connectThrough(
        { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
        target,
        8443
      )
      track(st, tunnel)
      assert.equal(request.version, 5)
      assert.equal(request.command, 1)
      assert.equal(request.reserved, 0)
      assert.equal(request.atyp, 4)
      assert.deepEqual(request.host, bytes)
      assert.equal(request.port, 8443)
      const reader = new SocketReader(tunnel)
      assert.equal((await reader.readExact(2)).toString('utf8'), 'V6')
    })
  }
})

test(
  'SOCKS5 encodes domain targets as ATYP 3 and parses split domain replies',
  { timeout: 10000 },
  async (t) => {
    let request
    const server = await startTcpServer(async (socket) => {
      const reader = new SocketReader(socket)
      await readSocks5Greeting(reader)
      socket.write(Buffer.from([0x05, 0x00]))
      request = await readSocks5ConnectRequest(reader)
      const boundHost = 'proxy.bound'
      const reply = socks5Reply(0x00, 0x03, domainAddress(boundHost), 0x1f90)
      for (const byte of reply) {
        socket.write(Buffer.from([byte]))
        await flushImmediate()
      }
      socket.write('DOM')
    })
    t.after(server.close)

    const tunnel = await connectThrough(
      { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
      'example.test',
      443
    )
    track(t, tunnel)
    assert.deepEqual(request, {
      version: 5,
      command: 1,
      reserved: 0,
      atyp: 3,
      host: 'example.test',
      port: 443
    })
    const reader = new SocketReader(tunnel)
    assert.equal((await reader.readExact(3)).toString('utf8'), 'DOM')
  }
)

test('SOCKS5 rejects unknown ATYP, invalid reply version, reserved bytes, and truncation', async (t) => {
  const cases = [
    {
      label: 'unknown address type',
      send: (socket) => socket.write(Buffer.from([0x05, 0x00, 0x00, 0x05, 1, 2, 3, 4, 0, 80])),
      pattern: /SOCKS5 proxy returned an unknown address type \(5\)/
    },
    {
      label: 'invalid reply version',
      send: (socket) => socket.write(Buffer.from([0x04, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80])),
      pattern: /Invalid SOCKS5 reply version \(4\)/
    },
    {
      label: 'non-zero reserved byte',
      send: (socket) => socket.write(Buffer.from([0x05, 0x00, 0x01, 0x01, 127, 0, 0, 1, 0, 80])),
      pattern: /Invalid SOCKS5 reply reserved byte \(1\)/
    },
    {
      label: 'truncated header',
      send: (socket) => socket.end(Buffer.from([0x05, 0x00])),
      pattern: /Proxy connection closed unexpectedly/
    },
    {
      label: 'truncated bound address',
      send: (socket) => socket.end(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0])),
      pattern: /Proxy connection closed unexpectedly/
    }
  ]
  for (const { label, send, pattern } of cases) {
    await t.test(label, async (st) => {
      const closed = deferred()
      const server = await startTcpServer(async (socket) => {
        socket.once('close', () => closed.resolve())
        const reader = new SocketReader(socket)
        await readSocks5Greeting(reader)
        socket.write(Buffer.from([0x05, 0x00]))
        await readSocks5ConnectRequest(reader)
        send(socket)
      })
      st.after(server.close)
      await assert.rejects(
        connectThrough(
          { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
          'example.test',
          80
        ),
        pattern
      )
      await closed.promise
    })
  }
})

test('SOCKS5 rejects truncated method replies and validates credentials/lengths before connecting', async (t) => {
  await t.test('truncated method reply', async (st) => {
    const closed = deferred()
    const server = await startTcpServer(async (socket) => {
      socket.once('close', () => closed.resolve())
      const reader = new SocketReader(socket)
      await readSocks5Greeting(reader)
      socket.end(Buffer.from([0x05]))
    })
    st.after(server.close)
    await assert.rejects(
      connectThrough(
        { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
        'example.test',
        80
      ),
      /Proxy connection closed unexpectedly/
    )
    await closed.promise
  })

  await t.test('invalid credentials and destinations rejected locally', async (st) => {
    let connections = 0
    const server = await startTcpServer(() => {
      connections++
    })
    st.after(server.close)
    const proxy = { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port }
    await assert.rejects(
      connectThrough({ ...proxy, username: 'user', password: 'x'.repeat(256) }, 'example.test', 80),
      /SOCKS5 credentials are too long/
    )
    await assert.rejects(
      connectThrough({ ...proxy, username: 'x'.repeat(256) }, 'example.test', 80),
      /SOCKS5 credentials are too long/
    )
    await assert.rejects(
      connectThrough(proxy, 'a'.repeat(256), 80),
      /SOCKS5 destination host name is invalid/
    )
    await assert.rejects(
      connectThrough(proxy, 'fe80::1%eth0', 80),
      /IPv6 zone identifiers are not supported through SOCKS5/
    )
    assert.equal(connections, 0)
  })
})

// ---------------------------------------------------------------------------
// AbortSignal and outer TLS
// ---------------------------------------------------------------------------

test('createProxyConnection honors a pre-aborted signal for every proxy type', async (t) => {
  let connections = 0
  const server = await startTcpServer(() => {
    connections++
  })
  t.after(server.close)
  const controller = new AbortController()
  controller.abort()
  for (const type of ['http', 'https', 'socks4', 'socks5']) {
    await assert.rejects(
      connectThrough(
        { enabled: true, type, host: '127.0.0.1', port: server.port },
        '127.0.0.1',
        80,
        { signal: controller.signal }
      ),
      (error) => error.name === 'AbortError'
    )
  }
  assert.equal(connections, 0)
})

test('AbortSignal cancels HTTP and SOCKS handshakes and closes the proxy socket', async (t) => {
  await t.test('HTTP CONNECT waiting for response headers', async (st) => {
    const started = deferred()
    const closed = deferred()
    const server = await startTcpServer(async (socket) => {
      socket.once('close', () => closed.resolve())
      const reader = new SocketReader(socket)
      await reader.readUntil(DELIMITER)
      started.resolve()
    })
    st.after(server.close)
    const controller = new AbortController()
    const pending = connectThrough(
      { enabled: true, type: 'http', host: '127.0.0.1', port: server.port },
      'example.test',
      80,
      { signal: controller.signal }
    )
    await started.promise
    controller.abort()
    await assert.rejects(pending, (error) => error.name === 'AbortError')
    await closed.promise
  })

  await t.test('SOCKS5 waiting for method reply', async (st) => {
    const started = deferred()
    const closed = deferred()
    const server = await startTcpServer(async (socket) => {
      socket.once('close', () => closed.resolve())
      const reader = new SocketReader(socket)
      await readSocks5Greeting(reader)
      started.resolve()
    })
    st.after(server.close)
    const controller = new AbortController()
    const pending = connectThrough(
      { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
      'example.test',
      80,
      { signal: controller.signal }
    )
    await started.promise
    controller.abort()
    await assert.rejects(pending, (error) => error.name === 'AbortError')
    await closed.promise
  })
})

test(
  'outer TLS handshake succeeds through a proxy and clears socket timeout',
  { timeout: 10000 },
  async (t) => {
    const origin = await startTcpServer(
      (socket) => {
        socket.on('data', (chunk) => socket.write(chunk))
      },
      { secure: true }
    )
    t.after(origin.close)

    const proxy = await startTcpServer(async (socket) => {
      const reader = new SocketReader(socket)
      await reader.readUntil(DELIMITER)
      const upstream = net.connect({ host: '127.0.0.1', port: origin.port })
      await new Promise((resolve, reject) => {
        upstream.once('connect', resolve)
        upstream.once('error', reject)
      })
      reader.detach()
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      socket.pipe(upstream)
      upstream.pipe(socket)
      socket.on('error', () => upstream.destroy())
      upstream.on('error', () => socket.destroy())
    })
    t.after(proxy.close)

    const tunnel = await connectThrough(
      { enabled: true, type: 'http', host: '127.0.0.1', port: proxy.port },
      'localhost',
      origin.port,
      { secure: true }
    )
    track(t, tunnel)
    assert.ok(tunnel instanceof tls.TLSSocket)
    assert.equal(tunnel.timeout, 0)
    const reader = new SocketReader(tunnel)
    tunnel.write('secure-ping')
    assert.equal((await reader.readExact(11)).toString('utf8'), 'secure-ping')
  }
)

test(
  'outer TLS handshake rejects when the tunnel closes during the handshake',
  { timeout: 10000 },
  async (t) => {
    const closed = deferred()
    const server = await startTcpServer(async (socket) => {
      socket.once('close', () => closed.resolve())
      const reader = new SocketReader(socket)
      await readSocks5Greeting(reader)
      socket.write(Buffer.from([0x05, 0x00]))
      await readSocks5ConnectRequest(reader)
      socket.write(socks5Reply(0x00))
      socket.end()
    })
    t.after(server.close)

    await assert.rejects(
      connectThrough(
        { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
        'localhost',
        443,
        { secure: true }
      ),
      /closed|disconnected|hang up|ECONNRESET|TLS/i
    )
    await closed.promise
  }
)

test(
  'AbortSignal cancels the outer TLS handshake and closes the tunnel',
  { timeout: 10000 },
  async (t) => {
    const helloSeen = deferred()
    const closed = deferred()
    const server = await startTcpServer(async (socket) => {
      socket.once('close', () => closed.resolve())
      const reader = new SocketReader(socket)
      await readSocks5Greeting(reader)
      socket.write(Buffer.from([0x05, 0x00]))
      await readSocks5ConnectRequest(reader)
      socket.write(socks5Reply(0x00))
      await reader.readExact(1, 2000)
      helloSeen.resolve()
    })
    t.after(server.close)

    const controller = new AbortController()
    const pending = connectThrough(
      { enabled: true, type: 'socks5', host: '127.0.0.1', port: server.port },
      'localhost',
      443,
      { secure: true, signal: controller.signal }
    )
    await helloSeen.promise
    controller.abort()
    await assert.rejects(pending, (error) => error.name === 'AbortError')
    await closed.promise
  }
)

// ---------------------------------------------------------------------------
// End-to-end createProxyConnection (secure=false) through each proxy type
// ---------------------------------------------------------------------------

test(
  'createProxyConnection tunnels an HTTP request end-to-end through every proxy type',
  { timeout: 15000 },
  async (t) => {
    const origin = await startHttpOrigin()
    t.after(origin.close)

    async function pipeToOrigin(socket, reader) {
      const upstream = net.connect({ host: '127.0.0.1', port: origin.port })
      await new Promise((resolve, reject) => {
        upstream.once('connect', resolve)
        upstream.once('error', reject)
      })
      reader.detach()
      socket.pipe(upstream)
      upstream.pipe(socket)
      socket.on('error', () => upstream.destroy())
      upstream.on('error', () => socket.destroy())
    }

    const cases = [
      {
        label: 'HTTP proxy',
        create: () =>
          startTcpServer(async (socket) => {
            const reader = new SocketReader(socket)
            const head = (await reader.readUntil(DELIMITER)).toString('utf8')
            assert.match(parseHeaders(head).firstLine, /^CONNECT 127\.0\.0\.1:\d+ HTTP\/1\.1$/)
            const upstream = net.connect({ host: '127.0.0.1', port: origin.port })
            await new Promise((resolve, reject) => {
              upstream.once('connect', resolve)
              upstream.once('error', reject)
            })
            reader.detach()
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
            socket.pipe(upstream)
            upstream.pipe(socket)
            socket.on('error', () => upstream.destroy())
            upstream.on('error', () => socket.destroy())
          }),
        proxy: (port) => ({ enabled: true, type: 'http', host: '127.0.0.1', port })
      },
      {
        label: 'HTTPS proxy',
        create: () =>
          startTcpServer(
            async (socket) => {
              const reader = new SocketReader(socket)
              await reader.readUntil(DELIMITER)
              const upstream = net.connect({ host: '127.0.0.1', port: origin.port })
              await new Promise((resolve, reject) => {
                upstream.once('connect', resolve)
                upstream.once('error', reject)
              })
              reader.detach()
              socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
              socket.pipe(upstream)
              upstream.pipe(socket)
              socket.on('error', () => upstream.destroy())
              upstream.on('error', () => socket.destroy())
            },
            { secure: true }
          ),
        proxy: (port) => ({ enabled: true, type: 'https', host: '127.0.0.1', port })
      },
      {
        label: 'SOCKS4 proxy',
        create: () =>
          startTcpServer(async (socket) => {
            const reader = new SocketReader(socket)
            const request = await readSocks4Request(reader)
            assert.equal(request.port, origin.port)
            await pipeToOrigin(socket, reader)
            socket.write(socks4Reply(0x5a))
          }),
        proxy: (port) => ({ enabled: true, type: 'socks4', host: '127.0.0.1', port })
      },
      {
        label: 'SOCKS5 proxy',
        create: () =>
          startTcpServer(async (socket) => {
            const reader = new SocketReader(socket)
            await readSocks5Greeting(reader)
            socket.write(Buffer.from([0x05, 0x00]))
            const request = await readSocks5ConnectRequest(reader)
            assert.equal(request.port, origin.port)
            await pipeToOrigin(socket, reader)
            socket.write(socks5Reply(0x00))
          }),
        proxy: (port) => ({ enabled: true, type: 'socks5', host: '127.0.0.1', port })
      },
      {
        label: 'SOCKS5 proxy with RFC 1929 auth',
        create: () =>
          startTcpServer(async (socket) => {
            const reader = new SocketReader(socket)
            const greeting = await readSocks5Greeting(reader)
            assert.deepEqual(greeting.methods, [0, 2])
            socket.write(Buffer.from([0x05, 0x02]))
            const auth = await readSocks5Auth(reader)
            const valid =
              auth.version === 1 &&
              auth.username.toString('utf8') === 'alice' &&
              auth.password.toString('utf8') === 's3cret'
            socket.write(Buffer.from([0x01, valid ? 0x00 : 0x01]))
            if (!valid) return socket.end()
            const request = await readSocks5ConnectRequest(reader)
            assert.equal(request.port, origin.port)
            await pipeToOrigin(socket, reader)
            socket.write(socks5Reply(0x00))
          }),
        proxy: (port) => ({
          enabled: true,
          type: 'socks5',
          host: '127.0.0.1',
          port,
          username: 'alice',
          password: 's3cret'
        })
      }
    ]

    for (const { label, create, proxy } of cases) {
      await t.test(label, async (st) => {
        const server = await create()
        st.after(server.close)
        const tunnel = await connectThrough(proxy(server.port), '127.0.0.1', origin.port)
        track(st, tunnel)
        tunnel.write('GET /via-proxy HTTP/1.1\r\nHost: origin.test\r\nConnection: close\r\n\r\n')
        const chunks = []
        for await (const chunk of tunnel) chunks.push(chunk)
        const response = Buffer.concat(chunks).toString('utf8')
        assert.match(response, /^HTTP\/1\.1 200 OK\r\n/)
        assert.ok(response.endsWith('origin:/via-proxy'))
      })
    }
  }
)
