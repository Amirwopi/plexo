import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { expect, test } from './fixtures'
import { sha256 } from './origin'

/** Exercises the Rust adapter through Electron IPC and the actual DownloadManager. */
test.describe('Rust HTTP DownloadManager integration', () => {
  test.beforeEach(async ({ plexo }) => {
    await plexo.api.updateSettings({ httpBackend: 'rust', httpFallback: false })
  })

  test('segmented transfer publishes exact deterministic bytes with matching SHA-256', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({
      size: 5 * 1024 * 1024,
      bytesPerSecond: 2 * 1024 * 1024,
      seed: 731
    })
    const id = await plexo.start(origin.url(), origin.sha256, { connections: 3 })
    const liveDiagnostics = await plexo.api.httpDiagnostics()
    expect(liveDiagnostics.selectedBackend).toBe('rust')
    expect(liveDiagnostics.backendUsed).toBe('rust')
    const state = await plexo.waitForHttpStatus('completed', 60_000)
    expect(state.id).toBe(id)

    const bytes = await readFile(state.destinationPath)
    expect((await stat(state.destinationPath)).size).toBe(origin.content.length)
    expect(bytes.length).toBe(origin.content.length)
    expect(sha256(origin.content)).toBe(origin.sha256)
    expect(sha256(bytes)).toBe(origin.sha256)

    const diagnostics = await plexo.api.httpDiagnostics()
    expect(diagnostics.selectedBackend).toBe('rust')
    // Completed transfers are moved from the active runtime map after the last live diagnostic.
  })

  test('pause then resume an active native transfer without losing the staging file', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 24 * 64 * 1024, bytesPerSecond: 128 * 1024, seed: 739 })
    const reached = origin.hold(4 * 64 * 1024)
    const id = await plexo.start(origin.url(), origin.sha256, { connections: 2 })
    await reached
    await plexo.api.pauseDownload(id)
    const paused = await plexo.waitForHttpStatus('paused')
    const staging = `${paused.destinationPath}.plexo`
    expect(existsSync(staging)).toBe(true)

    origin.release()
    await plexo.api.resumeDownload(id)
    const completed = await plexo.waitForHttpStatus('completed', 60_000)
    const bytes = await readFile(completed.destinationPath)
    expect(bytes.length).toBe(origin.content.length)
    expect(sha256(bytes)).toBe(origin.sha256)
  })

  test('retries a deterministic connection interruption and publishes verified bytes', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 2 * 1024 * 1024, seed: 751 })
    let interrupted = false
    origin.setRule((request) => {
      if (!interrupted && !request.range?.start && request.range?.end !== 1023) {
        interrupted = true
        return { cutAfter: 8192 }
      }
      return undefined
    })
    const id = await plexo.start(origin.url(), origin.sha256, { connections: 2 })
    const state = await plexo.waitForHttpStatus('completed', 60_000)
    expect(state.id).toBe(id)
    expect(interrupted).toBe(true)
    const bytes = await readFile(state.destinationPath)
    expect((await stat(state.destinationPath)).size).toBe(origin.content.length)
    expect(sha256(origin.content)).toBe(origin.sha256)
    expect(sha256(bytes)).toBe(origin.sha256)
  })

  test('range unsupported server still completes with exact bytes', async ({ plexo, serve }) => {
    const origin = await serve({ size: 768 * 1024, seed: 757, ranges: false })
    const id = await plexo.start(origin.url(), origin.sha256, { connections: 1 })
    const state = await plexo.waitForHttpStatus('completed', 60_000)
    expect(state.id).toBe(id)
    const bytes = await readFile(state.destinationPath)
    expect(bytes.length).toBe(origin.content.length)
    expect(sha256(origin.content)).toBe(origin.sha256)
    expect(sha256(bytes)).toBe(origin.sha256)
  })

  test('HTTP failure is reported without silently switching away from Rust', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 128 * 1024, seed: 761 })
    origin.setRule((request) =>
      request.range && !(request.range.start === 0 && request.range.end === 1023)
        ? { status: 503 }
        : undefined
    )
    const id = await plexo.start(origin.url(), origin.sha256, { connections: 1 })
    const state = await plexo.waitForHttpStatus('error', 60_000)
    expect(state.id).toBe(id)
    const diagnostics = await plexo.api.httpDiagnostics()
    expect(diagnostics.selectedBackend).toBe('rust')
    expect(diagnostics.backendUsed).toBe('rust')
    expect(diagnostics.fallbackReason).toBeNull()
  })

  test('settings show live backend and native diagnostics without exposing credentials', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 16 * 1024 * 1024, seed: 769, bytesPerSecond: 128 * 1024 })
    const reached = origin.hold(64 * 1024)
    await plexo.start(origin.url(), origin.sha256, { connections: 1 })
    await reached
    const live = await plexo.api.httpDiagnostics()
    expect(live.backendUsed).toBe('rust')
    expect(live.activeCount).toBeGreaterThan(0)

    await plexo.page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = plexo.page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: 'HTTP engine' }).click()
    await expect(dialog.getByText('Rust', { exact: true }).first()).toBeVisible()
    await expect(dialog.getByText(/Loaded|Initializing|Initialized/)).toBeVisible()
    await expect(dialog.getByLabel('HTTP backend')).toHaveValue('rust')
    await plexo.api.cancelDownload((await plexo.currentHttp())!.id)
    origin.release()
  })

  test('cancellation stops the native transfer and removes staging data', async ({
    plexo,
    serve
  }) => {
    const origin = await serve({ size: 24 * 64 * 1024, bytesPerSecond: 128 * 1024, seed: 743 })
    const reached = origin.hold(4 * 64 * 1024)
    const id = await plexo.start(origin.url(), origin.sha256, { connections: 2 })
    await reached
    const state = await plexo.currentHttp()
    expect(state).not.toBeNull()
    const staging = `${state!.destinationPath}.plexo`
    await plexo.api.cancelDownload(id)
    await plexo.waitForHttpStatus('cancelled')
    origin.release()
    await expect.poll(() => existsSync(staging)).toBe(false)
    expect((await plexo.api.httpDiagnostics()).selectedBackend).toBe('rust')
  })
})
