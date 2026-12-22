import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { test } from 'node:test'
import { build } from 'esbuild'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const temp = await mkdtemp(join(tmpdir(), 'plexo-ext-test-'))

const electronStub = join(temp, 'electron.mjs')
await writeFile(
  electronStub,
  `export const app = { isPackaged: false, getVersion: () => '1.1.6', getPath: () => ${JSON.stringify(temp)} };
export const nativeTheme = { themeSource: 'dark', shouldUseDarkColors: true };
export const safeStorage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => 'kwallet6',
  encryptString: (s) => Buffer.from('enc:' + s, 'utf8'),
  decryptString: (b) => {
    const t = Buffer.from(b).toString('utf8');
    if (!t.startsWith('enc:')) throw new Error('corrupt');
    return t.slice(4);
  }
};`
)

const settingsOut = join(temp, 'settings.mjs')
const bridgeOut = join(temp, 'bridge.mjs')
const profilesOut = join(temp, 'proxyProfiles.mjs')

function startHttpConnectProxy() {
  let hits = 0
  return new Promise((resolve) => {
    const server = createHttpServer()
    server.on('connect', (req, client, head) => {
      hits += 1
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

function readZipEntryNames(buffer) {
  assert.equal(buffer.readUInt32LE(0), 0x04034b50, 'archive should start with PKZIP signature')
  const names = []
  let offset = 0
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLen = buffer.readUInt16LE(offset + 26)
    const extraLen = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf-8')
    names.push(name)
    offset += 30 + nameLen + extraLen + compressedSize
  }
  return names
}

try {
  await Promise.all([
    build({
      entryPoints: ['extension/src/settings.ts'],
      outfile: settingsOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external'
    }),
    build({
      entryPoints: ['src/main/browserBridge.ts'],
      outfile: bridgeOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      alias: { electron: electronStub }
    }),
    build({
      entryPoints: ['src/main/proxyProfiles.ts'],
      outfile: profilesOut,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      alias: { electron: electronStub }
    })
  ])

  globalThis.chrome = { storage: { local: { get: async (d) => d, set: async () => {} } } }
  const extSettings = await import(pathToFileURL(settingsOut).href)
  const { createBridgeServer } = await import(pathToFileURL(bridgeOut).href)
  const { saveProxyProfile } = await import(pathToFileURL(profilesOut).href)

  await test('extension URL, domain, extension-filter, and proxy-field helpers work cleanly', () => {
    assert.equal(extSettings.siteOf('https://Drive.Google.com/file'), 'drive.google.com')
    assert.equal(extSettings.siteOf('*.Example.org'), 'example.org')
    assert.equal(extSettings.siteOf('not a host'), null)
    assert.equal(extSettings.excluded(['example.org'], ['https://cdn.example.org/app.zip']), true)
    assert.equal(extSettings.excluded(['example.org'], ['https://notexample.org/app.zip']), false)

    assert.equal(extSettings.normalizeExtension('.PDF '), 'pdf')
    assert.equal(extSettings.normalizeExtension('tar.gz'), null)
    assert.equal(extSettings.excludedExtension(['pdf', 'html'], 'report.PDF', undefined), true)
    assert.equal(
      extSettings.excludedExtension(['html'], undefined, 'https://example.com/page.html?x=1'),
      true
    )
    assert.equal(extSettings.excludedExtension(['html'], 'archive.zip', undefined), false)

    assert.equal(
      extSettings.extractDirectUrl('Download here: https://example.com/file.iso).'),
      'https://example.com/file.iso'
    )
    assert.equal(
      extSettings.extractDirectUrl('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567'),
      'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567'
    )
    assert.equal(extSettings.extractDirectUrl('javascript:alert(1)'), null)

    assert.deepEqual(extSettings.proxyFieldsOf('network'), { proxyMode: 'network' })
    assert.deepEqual(extSettings.proxyFieldsOf('direct'), { proxyMode: 'direct' })
    assert.deepEqual(extSettings.proxyFieldsOf('prof-1'), {
      proxyMode: 'proxy',
      proxyProfileId: 'prof-1'
    })
  })

  await test('browserBridge /ping exposes sanitized proxies & downloads, enforces origin checks, and routes /add through selected proxy profile', async () => {
    const proxy = await startHttpConnectProxy()
    const payload = Buffer.alloc(4096, 0x55)
    const origin = createHttpServer((req, res) => {
      if (req.headers.range === 'bytes=0-1023') {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes 0-1023/${payload.length}`,
          'Content-Length': '1024'
        })
        res.end(payload.subarray(0, 1024))
        return
      }
      res.writeHead(200, { 'Content-Length': String(payload.length) })
      res.end(payload)
    })
    await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve))
    const originPort = origin.address().port

    const savedEnabled = await saveProxyProfile({
      name: 'local-http',
      type: 'http',
      host: '127.0.0.1',
      port: proxy.port,
      username: 'secret-user',
      password: 'top-secret-password',
      enabled: true
    })
    await saveProxyProfile({
      name: 'disabled-proxy',
      type: 'socks5',
      host: '127.0.0.1',
      port: 10808,
      enabled: false
    })

    const offers = []
    let bridgePort = 0
    const bridge = createBridgeServer(
      {
        manager: {
          failedMatch: () => undefined,
          listDownloads: async () => [
            {
              seq: 1,
              blocks: [],
              state: { status: 'downloading', speedBytesPerSec: 2_097_152 }
            },
            {
              seq: 2,
              blocks: [],
              state: { status: 'queued', speedBytesPerSec: 0 }
            }
          ],
          httpDiagnostics: async () => ({
            selectedBackend: 'rust',
            backendUsed: 'rust',
            fallbackReason: null,
            nativeAvailable: true,
            nativeVersion: '0.1.0',
            nativeInitState: 'initialized',
            nativeBinaryPath: null,
            interfaceBindingSupported: true,
            activeHttpTransfers: 1
          })
        },
        offer: (offer) => offers.push(offer)
      },
      () => bridgePort
    )
    await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve))
    bridgePort = bridge.address().port

    try {
      // 1. Web page origins are rejected with 403.
      const blocked = await fetch(`http://127.0.0.1:${bridgePort}/ping`, {
        headers: { Origin: 'https://evil.example' }
      })
      assert.equal(blocked.status, 403)

      // 2. Extension /ping succeeds, includes sanitized enabled profiles (no secrets), and live download stats.
      const pingRes = await fetch(`http://127.0.0.1:${bridgePort}/ping`, {
        headers: { Origin: 'chrome-extension://abcdefghijklmnop' }
      })
      assert.equal(pingRes.status, 200)
      const pingText = await pingRes.text()
      assert.equal(pingText.includes('top-secret-password'), false)
      assert.equal(pingText.includes('secret-user'), false)
      const ping = JSON.parse(pingText)
      assert.equal(ping.app, 'plexo')
      assert.equal(ping.name, 'Plexo Ultra')
      assert.equal(ping.downloads.activeCount, 2)
      assert.equal(ping.downloads.runningCount, 1)
      assert.equal(ping.downloads.queuedCount, 1)
      assert.equal(ping.downloads.totalSpeedBytesPerSec, 2_097_152)
      assert.equal(ping.downloads.httpBackend, 'rust')
      assert.equal(ping.proxyProfiles.length, 1)
      assert.equal(ping.proxyProfiles[0].id, savedEnabled.id)
      assert.equal('password' in ping.proxyProfiles[0], false)
      assert.equal('username' in ping.proxyProfiles[0], false)

      // 3. POST /add with proxyMode: 'proxy' probes through the saved proxy profile and preserves proxyChoice.
      const addRes = await fetch(`http://127.0.0.1:${bridgePort}/add`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'moz-extension://1234-5678-abcd'
        },
        body: JSON.stringify({
          url: `http://127.0.0.1:${originPort}/bundle.iso`,
          proxyMode: 'proxy',
          proxyProfileId: savedEnabled.id,
          browser: { cookies: [], name: 'Firefox' }
        })
      })
      assert.equal(addRes.status, 200)
      const { token } = await addRes.json()
      assert.ok(proxy.hits() >= 1, 'probeUrl should have routed through the saved HTTP proxy')

      const confirmRes = await fetch(`http://127.0.0.1:${bridgePort}/confirm`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'moz-extension://1234-5678-abcd'
        },
        body: JSON.stringify({ token })
      })
      assert.equal(confirmRes.status, 200)
      assert.equal(offers.length, 1)
      assert.equal(offers[0].proxyChoice, savedEnabled.id)
      assert.equal(offers[0].probe.totalBytes, 4096)

      // Token cannot be replayed.
      const replay = await fetch(`http://127.0.0.1:${bridgePort}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      })
      assert.equal(replay.status, 410)

      // 4. Manual send hands off even if probe fails, while automatic capture returns 422.
      const deadUrl = 'http://127.0.0.1:1/unreachable.bin'
      const autoFail = await fetch(`http://127.0.0.1:${bridgePort}/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: deadUrl, proxyMode: 'direct' })
      })
      assert.equal(autoFail.status, 422)

      const manualOk = await fetch(`http://127.0.0.1:${bridgePort}/add`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: deadUrl, proxyMode: 'direct', manual: true })
      })
      assert.equal(manualOk.status, 200)
      const { token: manualToken } = await manualOk.json()
      const manualConfirm = await fetch(`http://127.0.0.1:${bridgePort}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: manualToken })
      })
      assert.equal(manualConfirm.status, 200)
      assert.equal(offers.length, 2)
      assert.equal(offers[1].url, deadUrl)
      assert.equal(offers[1].proxyChoice, 'direct')
      assert.equal(offers[1].probe, undefined)
    } finally {
      await Promise.all([
        new Promise((done) => {
          bridge.closeAllConnections()
          bridge.close(() => done())
        }),
        new Promise((done) => {
          origin.closeAllConnections()
          origin.close(() => done())
        }),
        proxy.close()
      ])
    }
  })

  await test('extension/build.mjs produces valid Chrome & Firefox manifests and ZIP/XPI packages', async () => {
    await execFileAsync(process.execPath, ['extension/build.mjs'])
    const pkg = JSON.parse(await readFile('package.json', 'utf-8'))
    const version = pkg.version.replace(/-.*$/, '')

    const chromeManifest = JSON.parse(
      await readFile('extension/dist/chrome/manifest.json', 'utf-8')
    )
    assert.equal(chromeManifest.manifest_version, 3)
    assert.equal(chromeManifest.version, version)
    assert.equal(chromeManifest.background.service_worker, 'background.js')
    assert.equal(chromeManifest.browser_specific_settings, undefined)
    assert.equal(chromeManifest.homepage_url, 'https://github.com/Amirwopi/Plexo-Ultra')

    const firefoxManifest = JSON.parse(
      await readFile('extension/dist/firefox/manifest.json', 'utf-8')
    )
    assert.equal(firefoxManifest.manifest_version, 3)
    assert.equal(firefoxManifest.version, version)
    assert.deepEqual(firefoxManifest.background.scripts, ['background.js'])
    assert.equal(
      firefoxManifest.browser_specific_settings.gecko.id,
      'plexo-ultra@amirwopi.github.io'
    )
    assert.deepEqual(
      firefoxManifest.browser_specific_settings.gecko.data_collection_permissions.required,
      ['none']
    )

    const chromeZip = await readFile(`extension/dist/plexo-ultra-extension-chrome-v${version}.zip`)
    const chromeEntries = readZipEntryNames(chromeZip)
    for (const required of [
      'manifest.json',
      'background.js',
      'popup.html',
      'popup.js',
      'options.html',
      'options.js',
      'ui.css'
    ]) {
      assert.ok(chromeEntries.includes(required), `Chrome ZIP missing ${required}`)
    }

    const firefoxXpi = await readFile(
      `extension/dist/plexo-ultra-extension-firefox-v${version}.xpi`
    )
    const firefoxEntries = readZipEntryNames(firefoxXpi)
    for (const required of [
      'manifest.json',
      'background.js',
      'popup.html',
      'popup.js',
      'options.html',
      'options.js',
      'ui.css'
    ]) {
      assert.ok(firefoxEntries.includes(required), `Firefox XPI missing ${required}`)
    }
  })
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
