import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DebugLogBuffer,
  REDACTED,
  isSensitiveKey,
  parseConsoleArgs,
  redactDebugText,
  sanitizeDebugValue
} from '../src/main/debug/logBuffer.ts'
import { isAuthorizedIpcFrameForAny } from '../src/main/ipc/authorization.ts'

const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

test('ring buffer is bounded, keeps newest entries and advances ids across clears', () => {
  assert.throws(() => new DebugLogBuffer(0), RangeError)
  const buffer = new DebugLogBuffer(3)
  for (let i = 1; i <= 5; i++) {
    buffer.add({ level: 'info', scope: `s${i}`, message: `message ${i}`, timestamp: 1000 + i })
  }
  const snapshot = buffer.snapshot()
  assert.deepEqual(
    snapshot.map((entry) => entry.id),
    [3, 4, 5]
  )
  assert.deepEqual(
    snapshot.map((entry) => entry.message),
    ['message 3', 'message 4', 'message 5']
  )
  assert.deepEqual(
    { ...buffer.stats(), size: buffer.snapshot().length },
    { limit: 3, size: 3, totalLogged: 5, droppedCount: 2, nextId: 6, generation: 0 }
  )
  assert.deepEqual(
    buffer.after(2).map((entry) => entry.id),
    [3, 4, 5]
  )
  assert.deepEqual(
    buffer.after(4).map((entry) => entry.id),
    [5]
  )
  assert.deepEqual(buffer.after(5), [])
  assert.deepEqual(
    buffer.after(0).map((entry) => entry.id),
    [3, 4, 5]
  )

  const cleared = buffer.clear()
  assert.equal(cleared.size, 0)
  assert.equal(cleared.generation, 1)
  assert.equal(cleared.nextId, 6)
  assert.equal(cleared.totalLogged, 5)
  assert.deepEqual(buffer.snapshot(), [])
  assert.deepEqual(buffer.after(0), [])

  const next = buffer.add({ level: 'warn', scope: 'after', message: 'after clear' })
  assert.equal(next.id, 6)
  assert.equal(buffer.stats().generation, 1)
  assert.equal(buffer.clear().generation, 2)
  assert.deepEqual(buffer.snapshot(), [])
})

test('message redaction removes URL userinfo, tokens, headers, schemes and assignments', () => {
  const samples = [
    [
      'GET https://alice:s3cret@example.com/file?token=abc123&x=1&X-Amz-Signature=deadbeef failed',
      ['alice', 's3cret', 'abc123', 'deadbeef'],
      ['https://[REDACTED]@example.com/file?token=[REDACTED]&x=1&X-Amz-Signature=[REDACTED]', 'x=1']
    ],
    [
      `Authorization: Bearer ${JWT}`,
      ['Bearer ey', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'],
      ['Authorization: [REDACTED]']
    ],
    [
      `proxy: Proxy-Authorization: Basic dXNlcjpwYXNz, host: example.com`,
      ['dXNlcjpwYXNz'],
      ['Proxy-Authorization: [REDACTED]', 'host: example.com']
    ],
    ['Cookie: sid=topsecret; csrf=xyz123', ['topsecret', 'xyz123'], ['Cookie: [REDACTED]']],
    ['Set-Cookie: session=abcdef; HttpOnly', ['abcdef'], ['Set-Cookie: [REDACTED]']],
    [
      'body {"password":"hunter2","user":"bob","nested":{"apiKey":"k-123"}}',
      ['hunter2', 'k-123'],
      ['"password":"[REDACTED]"', '"user":"bob"', '"apiKey":"[REDACTED]"']
    ],
    [
      'password=inlinepass&access_token=abc.def&refresh-token=zzz',
      ['inlinepass', 'abc.def', 'zzz'],
      ['password=[REDACTED]', 'access_token=[REDACTED]', 'refresh-token=[REDACTED]']
    ],
    [`jwt ${JWT} end`, ['SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'], ['jwt [REDACTED] end']],
    [
      'signed //alice:pw@cdn.example.com/a?key=secretkey&ok=1',
      ['alice', 'pw', 'secretkey'],
      ['//[REDACTED]@cdn.example.com/a?key=[REDACTED]&ok=1']
    ],
    [
      'callback https://app.example/oauth?code=oauthcode123&state=xyz',
      ['oauthcode123'],
      ['?code=[REDACTED]&state=xyz']
    ]
  ]
  for (const [input, forbidden, required] of samples) {
    const redacted = redactDebugText(input)
    for (const secret of forbidden)
      assert.ok(!redacted.includes(secret), `${input} leaked ${secret}`)
    for (const part of required)
      assert.ok(redacted.includes(part), `${input} -> ${redacted} missing ${part}`)
    // Idempotent: redacting an already-redacted line changes nothing.
    assert.equal(redactDebugText(redacted), redacted, `not idempotent for ${input}`)
  }

  const benign = 'GET https://example.com/path?page=2&x=1 tokenizer ok'
  assert.equal(redactDebugText(benign), benign)
})

test('structured value sanitization redacts by key and header shape, bounds and survives cycles', () => {
  const circular = { name: 'loop', password: 'hunter2' }
  circular.self = circular
  const error = new Error('download failed for https://bob:pa55@cdn.example.com/f?token=tok123')
  const data = {
    user: 'alice',
    password: 'hunter2',
    hasPassword: true,
    nested: {
      sealedPassword: 'sealed-value',
      apiHash: 'api-hash-value',
      accessToken: 'token-value',
      proxy: { host: 'proxy.example', port: 8080, username: 'alice', password: 'proxy-pass' }
    },
    headers: [
      { name: 'Authorization', value: `Bearer ${JWT}` },
      { name: 'X-Api-Key', value: 'header-key-value' },
      { name: 'Accept', value: 'application/json' }
    ],
    cookie: 'sid=cookie-value',
    url: new URL('https://user:pass@example.com/a?access_token=url-token&keep=1'),
    error,
    circular,
    big: 'x'.repeat(5000),
    count: 7,
    nothing: undefined
  }
  const sanitized = sanitizeDebugValue(data)
  const text = JSON.stringify(sanitized)
  for (const secret of [
    'hunter2',
    'sealed-value',
    'api-hash-value',
    'token-value',
    'proxy-pass',
    'header-key-value',
    'cookie-value',
    'user:pass',
    'url-token',
    'bob:pa55',
    'tok123',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  ]) {
    assert.ok(!text.includes(secret), `sanitized data leaked ${secret}: ${text}`)
  }
  assert.equal(sanitized.user, 'alice')
  assert.equal(sanitized.hasPassword, true)
  assert.equal(sanitized.password, REDACTED)
  assert.equal(sanitized.nested.sealedPassword, REDACTED)
  assert.equal(sanitized.nested.apiHash, REDACTED)
  assert.equal(sanitized.nested.accessToken, REDACTED)
  assert.equal(sanitized.nested.proxy.password, REDACTED)
  assert.equal(sanitized.nested.proxy.username, 'alice')
  assert.equal(sanitized.headers[0].value, REDACTED)
  assert.equal(sanitized.headers[1].value, REDACTED)
  assert.equal(sanitized.headers[2].value, 'application/json')
  assert.equal(sanitized.cookie, REDACTED)
  assert.equal(sanitized.url, 'https://[REDACTED]@example.com/a?access_token=[REDACTED]&keep=1')
  assert.equal(
    sanitized.error.message,
    'download failed for https://[REDACTED]@cdn.example.com/f?token=[REDACTED]'
  )
  assert.equal(sanitized.circular.self, '[Circular]')
  assert.equal(sanitized.circular.password, REDACTED)
  assert.equal(sanitized.big.length, 4000)
  assert.equal(sanitized.count, 7)
  assert.ok(!('nothing' in sanitized))

  assert.equal(isSensitiveKey('proxy-authorization'), true)
  assert.equal(isSensitiveKey('hasPassword'), true)
  assert.equal(isSensitiveKey('author'), false)
  assert.equal(isSensitiveKey('monkey'), false)
})

test('buffer redacts every stored entry and keeps structured data + operation ids', () => {
  const buffer = new DebugLogBuffer()
  const entry = buffer.add({
    level: 'error',
    scope: 'download',
    message: 'failed https://alice:s3cret@example.com/f?token=abc123 password=hunter2',
    operationId: 'op-123-https://bob:pw@example.com/x?token=zzz',
    data: { authorization: 'Bearer abcdef123456', hasPassword: true, downloadId: 'op-123' },
    timestamp: 1234
  })
  assert.equal(entry.timestamp, 1234)
  assert.ok(
    entry.message.includes('https://[REDACTED]@example.com/f?token=[REDACTED] password=[REDACTED]')
  )
  assert.equal(entry.operationId, 'op-123-https://[REDACTED]@example.com/x?token=[REDACTED]')
  assert.deepEqual(entry.data, {
    authorization: REDACTED,
    hasPassword: true,
    downloadId: 'op-123'
  })
  const stored = JSON.stringify(buffer.snapshot())
  for (const secret of ['s3cret', 'abc123', 'hunter2', 'abcdef123456', 'bob:pw', 'zzz']) {
    assert.ok(!stored.includes(secret), `stored buffer leaked ${secret}`)
  }
})

test('console arguments become scoped, structured log inputs', () => {
  const parsed = parseConsoleArgs('error', [
    '[plexo nzb] post failed for https://u:p@example.com/a?token=tok_9f8e7d',
    new Error('boom https://x:y@host/p?key=secret'),
    { password: 'hunter2', ok: true, url: 'https://a:b@host/x' }
  ])
  assert.equal(parsed.scope, 'nzb')
  assert.equal(parsed.level, 'error')
  assert.ok(Array.isArray(parsed.data))
  const buffer = new DebugLogBuffer()
  const entry = buffer.add(parsed)
  const stored = JSON.stringify(entry)
  for (const secret of ['u:p', 'tok_9f8e7d', 'x:y', 'secret', 'hunter2', 'a:b']) {
    assert.ok(!stored.includes(secret), `console entry leaked ${secret}: ${stored}`)
  }
  assert.equal(entry.scope, 'nzb')

  const plain = parseConsoleArgs('log', ['hello', { a: 1 }])
  assert.equal(plain.scope, 'console')
  assert.deepEqual(buffer.add(plain).data, { a: 1 })

  const mainScoped = parseConsoleArgs('warn', ['[plexo] native failed', 42])
  assert.equal(mainScoped.scope, 'main')
  assert.equal(mainScoped.data, undefined)

  // Process warnings arrive on stderr through console.error; keep them warnings.
  const nodeWarning = parseConsoleArgs('error', [
    "(node:25640) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set."
  ])
  assert.equal(nodeWarning.level, 'warn')
  const realError = parseConsoleArgs('error', ['[plexo] request failed'])
  assert.equal(realError.level, 'error')
})

test('multi-window IPC authorization requires each window to match its own URL and main frame', () => {
  const primaryFrame = { url: 'app://plexo/index.html' }
  const debugFrame = { url: 'app://plexo/debug.html' }
  const primaryContents = { mainFrame: primaryFrame }
  const debugContents = { mainFrame: debugFrame }
  const primary = { webContents: primaryContents, isDestroyed: () => false }
  const debug = { webContents: debugContents, isDestroyed: () => false }
  const targets = [
    { window: primary, trustedUrl: 'app://plexo/index.html' },
    { window: debug, trustedUrl: 'app://plexo/debug.html' }
  ]
  const event = (sender, frame) => ({ sender, senderFrame: frame })

  assert.equal(isAuthorizedIpcFrameForAny(event(primaryContents, primaryFrame), targets), true)
  assert.equal(isAuthorizedIpcFrameForAny(event(debugContents, debugFrame), targets), true)

  // A debug window claiming the primary URL, or a primary window claiming the debug URL, is denied.
  assert.equal(
    isAuthorizedIpcFrameForAny(event(debugContents, { url: 'app://plexo/index.html' }), targets),
    false
  )
  assert.equal(
    isAuthorizedIpcFrameForAny(event(primaryContents, { url: 'app://plexo/debug.html' }), targets),
    false
  )
  // Subframes, other windows, destroyed windows and missing windows are denied.
  assert.equal(
    isAuthorizedIpcFrameForAny(
      event(debugContents, { url: 'https://evil.example/debug.html' }),
      targets
    ),
    false
  )
  const otherContents = { mainFrame: { url: 'app://plexo/debug.html' } }
  assert.equal(
    isAuthorizedIpcFrameForAny(event(otherContents, otherContents.mainFrame), targets),
    false
  )
  assert.equal(
    isAuthorizedIpcFrameForAny(event(debugContents, debugFrame), [
      targets[0],
      { window: { ...debug, isDestroyed: () => true }, trustedUrl: 'app://plexo/debug.html' }
    ]),
    false
  )
  assert.equal(isAuthorizedIpcFrameForAny(event(debugContents, debugFrame), [targets[0]]), false)
  assert.equal(
    isAuthorizedIpcFrameForAny(event(debugContents, null), [
      { window: null, trustedUrl: 'app://plexo/debug.html' }
    ]),
    false
  )
})
