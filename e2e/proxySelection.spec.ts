import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { ProxyProfileSummary } from '../src/shared/types'
import { BLOCK, expect, test, type PlexoApp } from './fixtures'

/** HTTP CONNECT proxy that can require Basic credentials and counts every tunnel attempt. */
async function connectProxy(expectedAuth?: string): Promise<{
  port: number
  accepted: () => number
  refused: () => number
  close: () => Promise<void>
}> {
  let accepted = 0
  let refused = 0
  const proxy = createServer()
  proxy.on('connect', (request, client, head) => {
    if (expectedAuth && request.headers['proxy-authorization'] !== expectedAuth) {
      refused++
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    accepted++
    const [host, port] = request.url!.split(':')
    const target = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) target.write(head)
      target.pipe(client)
      client.pipe(target)
    })
    target.on('error', () => client.destroy())
    client.on('error', () => target.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  return {
    port: (proxy.address() as AddressInfo).port,
    accepted: () => accepted,
    refused: () => refused,
    close: () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections()
        proxy.close(() => resolve())
      })
  }
}

function canSeal(plexo: PlexoApp): Promise<boolean> {
  return plexo.electronApp.evaluate(
    ({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  )
}

test.describe('saved proxy profiles steer HTTP downloads', () => {
  test('a selected profile routes all traffic through the proxy and persists only its id', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({
      size: 12 * BLOCK,
      bytesPerSecond: 128 * 1024,
      seed: 901
    })
    const proxy = await connectProxy()
    try {
      const profile = await plexo.api.saveProxyProfile({
        name: 'Local tunnel',
        type: 'http',
        host: '127.0.0.1',
        port: proxy.port,
        enabled: true
      })
      const reached = origin.hold(2 * BLOCK)
      const id = await plexo.start(origin.url(), origin.sha256, {
        fileName: 'proxied.bin',
        proxySelection: { mode: 'proxy', profileId: profile.id },
        connections: 2
      })
      await reached
      expect(proxy.accepted()).toBeGreaterThan(0)
      // While the download is running its manifest stores the choice (profile id), not a route
      // with credentials or a silent direct fallback.
      const manifest = JSON.parse(
        await readFile(join(plexo.dirs.userData, 'downloads', id, 'manifest.json'), 'utf8')
      ) as { requestPayload?: { proxySelection?: unknown } }
      expect(manifest.requestPayload?.proxySelection).toEqual({
        mode: 'proxy',
        profileId: profile.id
      })
      origin.release()
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })

  test('authenticated profile credentials stay in the main process and reach the proxy', async ({
    plexo,
    serve
  }) => {
    test.skip(!(await canSeal(plexo)), 'needs a keychain to save proxy profile credentials')
    const origin = await serve({ size: 8 * BLOCK, seed: 903 })
    const auth = `Basic ${Buffer.from('profile-user:profile-secret-9d2f').toString('base64')}`
    const proxy = await connectProxy(auth)
    try {
      const profile = await plexo.api.saveProxyProfile({
        name: 'Authenticated tunnel',
        type: 'http',
        host: '127.0.0.1',
        port: proxy.port,
        username: 'profile-user',
        password: 'profile-secret-9d2f',
        enabled: true
      })
      expect(profile.hasPassword).toBe(true)
      await plexo.start(origin.url(), origin.sha256, {
        fileName: 'authenticated.bin',
        proxySelection: { mode: 'proxy', profileId: profile.id }
      })
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(0)
      expect(proxy.refused()).toBe(0)
      const saved = await readFile(join(plexo.dirs.userData, 'proxy-profiles.json'), 'utf8')
      expect(saved).not.toContain('profile-secret-9d2f')
      const listed = await plexo.api.listProxyProfiles()
      expect(JSON.stringify(listed)).not.toContain('profile-secret-9d2f')
    } finally {
      await proxy.close()
    }
  })

  test('direct mode ignores an enabled per-network proxy', async ({ plexo, serve }) => {
    const origin = await serve({ size: 8 * BLOCK, seed: 905 })
    const proxy = await connectProxy()
    try {
      await plexo.api.updateSettings({
        networkPreferences: {
          a: { proxy: { enabled: true, type: 'http', host: '127.0.0.1', port: proxy.port } }
        }
      })
      await plexo.start(origin.url(), origin.sha256, {
        fileName: 'direct.bin',
        proxySelection: { mode: 'direct' }
      })
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBe(0)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })

  test('a disabled profile fails closed at start, then a paused download resumes after re-enabling', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({
      size: 24 * BLOCK,
      bytesPerSecond: 128 * 1024,
      seed: 907
    })
    const proxy = await connectProxy()
    try {
      const saved = await plexo.api.saveProxyProfile({
        name: 'Switchable tunnel',
        type: 'http',
        host: '127.0.0.1',
        port: proxy.port,
        enabled: false
      })
      await expect(
        plexo.start(origin.url(), origin.sha256, {
          fileName: 'blocked.bin',
          proxySelection: { mode: 'proxy', profileId: saved.id }
        })
      ).rejects.toThrow(/disabled/i)
      expect(proxy.accepted()).toBe(0)
      expect((await plexo.api.listDownloads()).length).toBe(0)

      await plexo.api.saveProxyProfile({
        id: saved.id,
        name: 'Switchable tunnel',
        type: 'http',
        host: '127.0.0.1',
        port: proxy.port,
        enabled: true
      })
      const reached = origin.hold(4 * BLOCK)
      const id = await plexo.start(origin.url(), origin.sha256, {
        fileName: 'blocked.bin',
        proxySelection: { mode: 'proxy', profileId: saved.id },
        connections: 2
      })
      await reached
      await plexo.api.pauseDownload(id)
      const paused = await plexo.waitForHttpStatus('paused')
      expect(paused.bytesDownloaded).toBeGreaterThan(0)
      origin.release()

      // Disable while Plexo is closed: the restored item must show the reason, not connect direct.
      const updated: ProxyProfileSummary = await plexo.api.saveProxyProfile({
        id: saved.id,
        name: 'Switchable tunnel',
        type: 'http',
        host: '127.0.0.1',
        port: proxy.port,
        enabled: false
      })
      expect(updated.id).toBe(saved.id)
      await plexo.relaunch()
      const restored = await plexo.currentHttp()
      expect(restored?.id).toBe(id)
      expect(restored?.status).toBe('error')
      expect(restored?.error).toMatch(/disabled/i)
      const before = proxy.accepted()

      // Re-enable the same profile and Resume: the manager re-resolves it and finishes via proxy.
      await plexo.api.saveProxyProfile({
        id: saved.id,
        name: 'Switchable tunnel',
        type: 'http',
        host: '127.0.0.1',
        port: proxy.port,
        enabled: true
      })
      await plexo.api.resumeDownload(id)
      await plexo.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(before)
    } finally {
      await proxy.close()
    }
  })
})
