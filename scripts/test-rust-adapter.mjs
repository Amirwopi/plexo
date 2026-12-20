import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const temp = await mkdtemp(join(tmpdir(), 'plexo-rust-adapter-'))
const output = join(temp, 'adapter.mjs')
try {
  await build({
    entryPoints: ['src/main/download/rustHttpTransfer.ts'],
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    alias: { electron: join(process.cwd(), 'scripts/test-electron-stub.mjs') }
  })
  const { RustHttpTransfer } = await import(pathToFileURL(output).href)
  const cases = await import(
    pathToFileURL(join(process.cwd(), 'scripts/rust-adapter-cases.mjs')).href
  )
  await cases.runAdapterCases(RustHttpTransfer, { temp, assert, stat, writeFile, join })
  console.log('RustHttpTransfer deterministic adapter cases passed')
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
