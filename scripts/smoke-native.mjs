import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
if (process.platform !== 'win32' && process.platform !== 'linux') {
  throw new Error('Native smoke supports Windows and Linux only')
}
const platform = process.platform === 'win32' ? 'win' : 'linux'
const bindingPath = join(
  root,
  'resources',
  'native',
  `plexo_core_native-${platform}-${process.arch}.node`
)
const native = createRequire(import.meta.filename)(bindingPath)
const payload = Buffer.alloc(2 * 1024 * 1024)
for (let i = 0; i < payload.length; i++) payload[i] = i % 251
let rangesSeen = 0
const server = createServer((request, response) => {
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
  if (!range) {
    response.writeHead(200, { 'Content-Length': payload.length })
    response.end(payload)
    return
  }
  rangesSeen++
  const start = Number(range[1])
  const end = Number(range[2])
  const body = payload.subarray(start, end + 1)
  response.writeHead(206, {
    'Accept-Ranges': 'bytes',
    'Content-Length': body.length,
    'Content-Range': `bytes ${start}-${end}/${payload.length}`
  })
  response.end(body)
})

const directory = await mkdtemp(join(tmpdir(), 'plexo-native-smoke-'))
const stagingPath = join(directory, 'download.part')
await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
const address = server.address()
assert(address && typeof address === 'object')
try {
  await native.initialize()
  const id = await native.startHttpDownload({
    url: `http://127.0.0.1:${address.port}/file.bin`,
    stagingPath,
    maxConnections: 4
  })
  let state
  for (let attempt = 0; attempt < 1000; attempt++) {
    state = await native.getHttpDownloadState(id)
    if (['completed', 'error', 'cancelled'].includes(state.status)) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(state.status, 'completed', state.error)
  assert.equal(state.completed, payload.length)
  assert(rangesSeen > 1, `expected probe and parallel ranges, observed ${rangesSeen}`)
  assert.deepEqual(await readFile(stagingPath), payload)
  await native.shutdown()
  process.stdout.write(`Native segmented HTTP smoke passed (${rangesSeen} range requests).\n`)
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(directory, { recursive: true, force: true })
}
