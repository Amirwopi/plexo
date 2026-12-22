import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanupStalePendingUpdates, compareVersions } from '../src/main/updaterCleanup.ts'

await test('compareVersions orders release and prerelease semvers accurately', () => {
  assert.equal(compareVersions('1.1.4', '1.1.4'), 0)
  assert.ok(compareVersions('1.1.4', '1.1.5') < 0)
  assert.ok(compareVersions('1.1.5', '1.1.4') > 0)
  assert.ok(compareVersions('1.0.0-rc.15', '1.0.0') < 0)
  assert.ok(compareVersions('1.0.0-rc.2', '1.0.0-rc.10') < 0)
  assert.equal(compareVersions('not-a-version', '1.1.5'), null)
})

await test('cleanupStalePendingUpdates removes older/equal installers and keeps newer queued updates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plexo-updater-cleanup-'))
  try {
    await writeFile(join(dir, 'plexo-1.1.3-setup.exe'), 'old')
    await writeFile(join(dir, 'plexo-1.1.5-setup.exe'), 'current')
    await writeFile(join(dir, 'plexo-1.1.5-setup.exe.blockmap'), 'current-map')
    await writeFile(join(dir, 'plexo-1.1.6-setup.exe'), 'newer')
    await writeFile(join(dir, 'plexo-1.1.6-setup.exe.blockmap'), 'newer-map')
    await writeFile(
      join(dir, 'update-info.json'),
      JSON.stringify({ fileName: 'plexo-1.1.5-setup.exe' })
    )

    const removed = await cleanupStalePendingUpdates(dir, '1.1.5')
    assert.deepEqual(removed.sort(), [
      'plexo-1.1.3-setup.exe',
      'plexo-1.1.5-setup.exe',
      'plexo-1.1.5-setup.exe.blockmap',
      'update-info.json'
    ])
    assert.deepEqual((await readdir(dir)).sort(), [
      'plexo-1.1.6-setup.exe',
      'plexo-1.1.6-setup.exe.blockmap'
    ])

    // If update-info.json points to a newer queued installer, keep it intact.
    await writeFile(
      join(dir, 'update-info.json'),
      JSON.stringify({ fileName: 'plexo-1.1.6-setup.exe' })
    )
    const removed2 = await cleanupStalePendingUpdates(dir, '1.1.5')
    assert.deepEqual(removed2, [])
    assert.deepEqual((await readdir(dir)).sort(), [
      'plexo-1.1.6-setup.exe',
      'plexo-1.1.6-setup.exe.blockmap',
      'update-info.json'
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
