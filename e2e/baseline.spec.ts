import { readdir, stat } from 'node:fs/promises'
import { cpus, release, totalmem } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'

test('records a repeatable local HTTP baseline sample', async ({ plexo, serve }) => {
  test.setTimeout(180_000)
  const fileBytes = 64 * 1024 * 1024
  const perResponseLimit = 8 * 1024 * 1024
  const origin = await serve({ size: fileBytes, bytesPerSecond: perResponseLimit })
  const startTime = performance.now()
  const cpuBefore = await plexo.evaluateMain(() => process.cpuUsage(), null)
  let peakRss = await plexo.evaluateMain(() => process.memoryUsage().rss, null)
  let sampleInFlight = false
  const sampler = setInterval(() => {
    if (sampleInFlight || !plexo.alive) return
    sampleInFlight = true
    void plexo
      .evaluateMain(() => process.memoryUsage().rss, null)
      .then((rss) => {
        peakRss = Math.max(peakRss, rss)
      })
      .finally(() => {
        sampleInFlight = false
      })
  }, 250)

  try {
    const id = await plexo.start(origin.url(), origin.sha256, { connections: 2 })
    await plexo.waitUntil((state) => state.id === id && state.status === 'completed', 120_000)
    const elapsedMs = performance.now() - startTime
    const cpuAfter = await plexo.evaluateMain(() => process.cpuUsage(), null)
    const cpuMicros = cpuAfter.user - cpuBefore.user + (cpuAfter.system - cpuBefore.system)
    const requests = origin.chunkRequests()
    const ranges = requests.map((request) =>
      request.range ? `${request.range.start}-${request.range.end ?? ''}` : 'full'
    )
    const repeatedExactRanges = ranges.length - new Set(ranges).size
    const diskFiles = await readdir(plexo.dirs.dest)
    const downloadedFile = join(plexo.dirs.dest, diskFiles[0])
    const committedBytes = (await stat(downloadedFile)).size
    const networkBytes = origin.log.reduce((sum, request) => sum + request.bytesSent, 0)
    const result = {
      kind: 'existing-typescript-http-engine',
      date: new Date().toISOString(),
      operatingSystem: `${process.platform} ${release()}`,
      architecture: process.arch,
      cpuModel: cpus()[0]?.model ?? 'unknown',
      logicalCpus: cpus().length,
      totalMemoryBytes: totalmem(),
      nodeVersion: process.version,
      electronVersion: await plexo.evaluateMain(() => process.versions.electron, null),
      fileBytes,
      server: {
        kind: 'loopback HTTP range server',
        perResponseLimitBytesPerSecond: perResponseLimit
      },
      streamCount: 2,
      elapsedMs,
      throughputBytesPerSecond: committedBytes / (elapsedMs / 1000),
      mainProcessCpuPercentOfOneCore: (cpuMicros / 1000 / elapsedMs) * 100,
      mainProcessPeakRssBytes: peakRss,
      rssSampleIntervalMs: 250,
      committedBytes,
      physicalDiskWriteBytes: null,
      diskWriteLatencyMs: null,
      bufferedPayloadPeakBytes: null,
      maxServerActiveSockets: origin.maxActiveSockets,
      activeServerSocketsAtCompletion: origin.activeSockets,
      httpChunkRequests: requests.length,
      repeatedExactRangeRequests: repeatedExactRanges,
      retriesAndHedgesAreNotSeparated: true,
      totalServerBodyBytes: networkBytes,
      measurementLimitations: [
        'CPU and RSS are for the Electron main process only; renderer and server processes are excluded.',
        'Disk output is logical committed file size; physical device writes and write latency are not exposed by the current engine.',
        'The current engine does not expose peak in-flight payload buffering.',
        'Repeated identical ranges are counted; retries and hedges cannot be distinguished from this fixture log alone.'
      ]
    }
    expect(committedBytes).toBe(fileBytes)
    expect(origin.maxActiveSockets).toBeGreaterThan(0)
    expect(plexo.output.join('')).not.toContain('native core initialization failed')
    console.log(`[baseline] ${JSON.stringify(result)}`)
  } finally {
    clearInterval(sampler)
  }
})
