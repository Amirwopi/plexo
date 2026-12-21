import { BLOCK, expect, test } from './fixtures'

test.describe('HTTP backend policy', () => {
  test('new installs select Rust and run supported downloads natively', async ({
    plexo,
    serve
  }) => {
    const diagnostics = await plexo.api.httpDiagnostics()
    expect(diagnostics.selectedBackend).toBe('rust')
    const origin = await serve({ size: 8 * BLOCK, seed: 911 })
    await plexo.start(origin.url(), origin.sha256)
    await plexo.waitForHttpStatus('completed', 30_000)
    const after = await plexo.api.httpDiagnostics()
    expect(after.selectedBackend).toBe('rust')
    expect(after.backendUsed).toBe('rust')
    expect(after.fallbackReason).toBeNull()
  })

  test('a global speed limit stays on Rust; per-network limits fall back to TypeScript', async ({
    plexo,
    serve
  }) => {
    // A global limit is enforced natively, so no fallback is needed.
    await plexo.api.updateSettings({ speedLimit: 4 * 1024 * 1024, httpFallback: false })
    const first = await serve({ size: 8 * BLOCK, seed: 913 })
    await plexo.start(first.url(), first.sha256, { fileName: 'global-limit.bin' })
    await plexo.waitForHttpStatus('completed', 30_000)
    const globalDiagnostics = await plexo.api.httpDiagnostics()
    expect(globalDiagnostics.backendUsed).toBe('rust')
    expect(globalDiagnostics.fallbackReason).toBeNull()

    // Per-network rates/data budgets need manager-side accounting: with fallback enabled they use
    // the reference TypeScript backend, which enforces them, and say why.
    await plexo.api.updateSettings({
      speedLimit: undefined,
      httpFallback: true,
      networkPreferences: { a: { speedLimit: 2 * 1024 * 1024 } }
    })
    const second = await serve({ size: 8 * BLOCK, seed: 915 })
    await plexo.start(second.url(), second.sha256, { fileName: 'per-network-limit.bin' })
    await plexo.waitForHttpStatus('completed', 30_000)
    const fallback = await plexo.api.httpDiagnostics()
    expect(fallback.selectedBackend).toBe('rust')
    expect(fallback.backendUsed).toBe('typescript')
    expect(fallback.fallbackReason).toMatch(/per-network speed\/data limits/)
    expect(fallback.fallbackEnabled).toBe(true)
  })

  test('with fallback disabled an unenforceable limit fails closed on Rust', async ({
    plexo,
    serve
  }) => {
    await plexo.api.updateSettings({
      httpBackend: 'rust',
      httpFallback: false,
      networkPreferences: { a: { speedLimit: 2 * 1024 * 1024 } }
    })
    const origin = await serve({ size: 4 * BLOCK, seed: 917 })
    await plexo.start(origin.url(), origin.sha256)
    const failed = await plexo.waitForHttpStatus('error', 15_000)
    expect(failed.error).toMatch(/per-network speed\/data limits/)
    const diagnostics = await plexo.api.httpDiagnostics()
    expect(diagnostics.selectedBackend).toBe('rust')
    expect(diagnostics.backendUsed).toBe('rust')
    expect(diagnostics.fallbackReason).toMatch(/per-network speed\/data limits/)
  })

  test('a paused download restored on relaunch resumes on the configured Rust backend', async ({
    plexo,
    serve
  }) => {
    await plexo.api.updateSettings({ httpBackend: 'rust', httpFallback: false })
    const origin = await serve({
      size: 24 * BLOCK,
      bytesPerSecond: 128 * 1024,
      seed: 919
    })
    const reached = origin.hold(4 * BLOCK)
    const id = await plexo.start(origin.url(), origin.sha256, {
      fileName: 'restored-rust.bin',
      connections: 2
    })
    await reached
    await plexo.api.pauseDownload(id)
    const paused = await plexo.waitForHttpStatus('paused')
    expect(paused.bytesDownloaded).toBeGreaterThan(0)
    origin.release()

    await plexo.relaunch()
    await plexo.api.resumeDownload(id)
    await plexo.waitForHttpStatus('completed', 30_000)
    const diagnostics = await plexo.api.httpDiagnostics()
    expect(diagnostics.selectedBackend).toBe('rust')
    expect(diagnostics.backendUsed).toBe('rust')
    expect(diagnostics.fallbackReason).toBeNull()
  })
})
