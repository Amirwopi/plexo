import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './fixtures'

const PROXY_ID = '11111111-1111-4111-8111-111111111111'

test.describe('Advanced Debug window', () => {
  test('opens from Plexo, streams redacted logs, filters, copies, exports, clears and closes independently', async ({
    plexo,
    dirs
  }) => {
    // Seed credentials in both credential stores before the snapshot is built: none of these
    // values may show up in the debug window or in its export.
    await writeFile(
      join(dirs.userData, 'proxy-profiles.json'),
      JSON.stringify({
        version: 1,
        profiles: [
          {
            id: PROXY_ID,
            name: 'Seed Proxy',
            type: 'http',
            host: 'proxy.example',
            port: 3128,
            username: 'proxy-user',
            hasPassword: true,
            enabled: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            encryptedPassword: 'sealed-profile-secret-that-must-not-appear'
          }
        ]
      })
    )
    const settingsPath = join(dirs.userData, 'app-settings.json')
    let existingSettings: Record<string, unknown> = {}
    try {
      existingSettings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>
    } catch {
      // No settings file yet (first run): the seeded network preference is enough.
    }
    const existingPreferences = (existingSettings.networkPreferences ?? {}) as Record<
      string,
      unknown
    >
    await writeFile(
      settingsPath,
      JSON.stringify({
        ...existingSettings,
        networkPreferences: {
          ...existingPreferences,
          a: {
            proxy: {
              enabled: true,
              type: 'http',
              host: 'netproxy.example',
              port: 8888,
              username: 'netuser',
              password: 'plain-network-proxy-secret',
              sealedPassword: 'sealed-network-proxy-secret'
            }
          }
        }
      })
    )

    const page = plexo.page
    await page.evaluate(() => {
      console.log(
        'debug-e2e-marker https://alice:supersecret@example.com/file?token=tok123 password=hunter2',
        { structured: { ok: true, password: 'hunter2' } }
      )
      console.error(
        'debug-e2e-error',
        new Error('boom https://bob:errpass@example.com/x?token=errtok')
      )
    })

    // Open from the TitleBar bug button.
    const debugWindowPromise = plexo.electronApp.waitForEvent('window', (candidate) =>
      candidate.url().includes('debug.html')
    )
    await page.getByRole('button', { name: 'Open Advanced Debug' }).click()
    const debugPage = await debugWindowPromise
    await debugPage.waitForLoadState('domcontentloaded')

    await expect(debugPage.getByRole('heading', { name: 'Advanced Debug' })).toBeVisible()
    for (const title of [
      'Application',
      'HTTP engine',
      'Native module',
      'Downloads',
      'Proxy profiles',
      'Settings (sanitized)'
    ]) {
      await expect(debugPage.getByRole('heading', { name: title })).toBeVisible()
    }
    await expect(debugPage.getByText('Electron', { exact: true })).toBeVisible()
    await expect(debugPage.getByText('Selected backend')).toBeVisible()
    await expect(debugPage.getByText('secrets redacted on write')).toBeVisible()
    await expect(debugPage.getByText('Seed Proxy')).toBeVisible()
    await expect(debugPage.getByText(/password saved/).first()).toBeVisible()

    // Live renderer logs arrive and are redacted in place (message and structured data).
    const logList = debugPage.getByTestId('debug-log-list')
    await expect(logList).toContainText('debug-e2e-marker')
    await expect(logList).toContainText('debug-e2e-error')
    const markerRow = logList.getByRole('button', { name: /debug-e2e-marker/ })
    await markerRow.click()
    await expect(logList.locator('pre')).toContainText('"password": "[REDACTED]"')
    await expect(logList.locator('pre')).toContainText('"ok": true')

    const debugBody = await debugPage.locator('body').innerText()
    for (const secret of [
      'supersecret',
      'tok123',
      'hunter2',
      'errpass',
      'errtok',
      'sealed-profile-secret-that-must-not-appear',
      'plain-network-proxy-secret',
      'sealed-network-proxy-secret'
    ]) {
      expect(debugBody, `debug window leaked ${secret}`).not.toContain(secret)
    }
    expect(debugBody).toContain('[REDACTED]')

    // Settings JSON view is sanitized too.
    await debugPage.getByText('Sanitized settings JSON').click()
    const settingsJson = await debugPage.locator('details pre').innerText()
    expect(settingsJson).toContain('"hasPassword": true')
    expect(settingsJson).not.toContain('plain-network-proxy-secret')
    expect(settingsJson).not.toContain('sealed-network-proxy-secret')

    // Level filters and search.
    await debugPage.getByRole('button', { name: /^Error/ }).click()
    await expect(logList).toContainText('debug-e2e-error')
    await expect(logList).not.toContainText('debug-e2e-marker')
    await debugPage.getByRole('textbox', { name: 'Search logs' }).fill('no-such-log-entry-xyz')
    await expect(debugPage.getByText('No logs match these filters')).toBeVisible()
    await debugPage.getByRole('button', { name: 'Reset filters' }).first().click()
    await expect(logList).toContainText('debug-e2e-marker')
    await expect(logList).toContainText('debug-e2e-error')

    // Pause buffers incoming entries and Resume merges them.
    await debugPage.getByRole('button', { name: 'Pause live' }).click()
    await page.evaluate(() => console.log('debug-e2e-paused-marker'))
    await expect(debugPage.getByText(/Paused · \+\d+ buffered/)).toBeVisible()
    await expect(logList).not.toContainText('debug-e2e-paused-marker')
    await debugPage.getByRole('button', { name: 'Resume live' }).click()
    await expect(logList).toContainText('debug-e2e-paused-marker')

    // Copy filtered text.
    await debugPage.getByRole('button', { name: 'Copy', exact: true }).click()
    await expect(debugPage.getByText(/Copied \d+ log entries?/)).toBeVisible()
    const copied = await plexo.api.readClipboardText()
    expect(copied).toContain('debug-e2e-marker')
    expect(copied).toContain('[REDACTED]')
    expect(copied).not.toContain('hunter2')
    expect(copied).not.toContain('supersecret')

    // Export the full snapshot as JSON through a stubbed save dialog.
    const exportPath = join(dirs.userData, 'debug-export.json')
    await plexo.evaluateMain(({ dialog }, target) => {
      dialog.showSaveDialog = (async () => ({ canceled: false, filePath: target })) as never
    }, exportPath)
    await debugPage.getByRole('button', { name: /Export/ }).click()
    await expect(debugPage.getByText(/Exported debug snapshot to/)).toBeVisible()
    const exported = JSON.parse(await readFile(exportPath, 'utf8'))
    expect(typeof exported.app.version).toBe('string')
    expect(exported.app.version.length).toBeGreaterThan(0)
    expect(['rust', 'typescript']).toContain(exported.http.selectedBackend)
    expect(typeof exported.native.available).toBe('boolean')
    expect(exported.proxies).toHaveLength(1)
    expect(exported.proxies[0]).toMatchObject({
      id: PROXY_ID,
      name: 'Seed Proxy',
      hasPassword: true
    })
    expect(JSON.stringify(exported.proxies)).not.toContain('sealed-profile-secret')
    expect(exported.settings.networkPreferences.a.proxy.hasPassword).toBe(true)
    expect(
      exported.logs.some((entry: { message: string }) => entry.message.includes('debug-e2e-marker'))
    ).toBe(true)
    const exportText = JSON.stringify(exported)
    for (const secret of [
      'supersecret',
      'tok123',
      'hunter2',
      'errpass',
      'errtok',
      'sealed-profile-secret-that-must-not-appear',
      'plain-network-proxy-secret',
      'sealed-network-proxy-secret'
    ]) {
      expect(exportText, `export leaked ${secret}`).not.toContain(secret)
    }

    // Clear.
    await debugPage.getByRole('button', { name: 'Clear', exact: true }).click()
    await expect(debugPage.getByText('No logs yet')).toBeVisible()

    // Closing the debug window leaves the primary window and the app running.
    await debugPage.close()
    await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible()
    expect(plexo.alive).toBe(true)
    await expect
      .poll(
        () => plexo.electronApp.windows().filter((win) => win.url().includes('debug.html')).length
      )
      .toBe(0)

    // Reopen with the keyboard shortcut; the ring kept the window-lifecycle entries logged since.
    const shortcut = process.platform === 'darwin' ? 'Meta+Shift+D' : 'Control+Shift+D'
    const reopenedPromise = plexo.electronApp.waitForEvent('window', (candidate) =>
      candidate.url().includes('debug.html')
    )
    await page.bringToFront()
    await page.keyboard.press(shortcut)
    const reopened = await reopenedPromise
    await reopened.waitForLoadState('domcontentloaded')
    await expect(reopened.getByRole('heading', { name: 'Advanced Debug' })).toBeVisible()
    await expect(reopened.getByTestId('debug-log-list')).toContainText('Debug window opened')
    await reopened.close()
    await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible()
    expect(plexo.alive).toBe(true)
  })
})
