import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { build } from 'vite'

const root = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(root, '..')
const out = join(root, 'dist')
const scripts = join(out, 'scripts')

// Standard IEEE 802.3 CRC-32 lookup table for ZIP archive headers.
const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  CRC_TABLE[i] = c >>> 0
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

async function listFilesRecursive(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const files = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full)))
    } else if (entry.isFile()) {
      files.push(full)
    }
  }
  return files
}

/**
 * Writes a standard ZIP archive (also valid as a Firefox .xpi) with zero external tools so
 * packaging works identically on Windows, Linux, and CI.
 */
async function createZipFromDir(sourceDir, zipPath) {
  const filePaths = await listFilesRecursive(sourceDir)
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const filePath of filePaths) {
    const relName = relative(sourceDir, filePath).replace(/\\/g, '/')
    const nameBuf = Buffer.from(relName, 'utf-8')
    const raw = await readFile(filePath)
    const deflated = deflateRawSync(raw, { level: 9 })
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const checksum = crc32(raw)
    const info = await stat(filePath)
    const dt = new Date(info.mtimeMs)
    const dosTime =
      ((dt.getHours() & 0x1f) << 11) |
      ((dt.getMinutes() & 0x3f) << 5) |
      ((dt.getSeconds() >> 1) & 0x1f)
    const dosDate =
      ((Math.max(1980, dt.getFullYear()) - 1980) << 9) | ((dt.getMonth() + 1) << 5) | dt.getDate()

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0) // Local file header signature
    local.writeUInt16LE(20, 4) // Version needed to extract (2.0)
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28) // Extra field length
    localParts.push(local, nameBuf, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0) // Central directory header signature
    central.writeUInt16LE(20, 4) // Version made by
    central.writeUInt16LE(20, 6) // Version needed
    central.writeUInt16LE(0x0800, 8) // UTF-8 filename flag
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // Extra length
    central.writeUInt16LE(0, 32) // Comment length
    central.writeUInt16LE(0, 34) // Disk number start
    central.writeUInt16LE(0, 36) // Internal file attributes
    central.writeUInt32LE(0, 38) // External file attributes
    central.writeUInt32LE(offset, 42) // Relative offset of local header
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + body.length
  }

  const centralDirSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // End of central directory signature
  eocd.writeUInt16LE(0, 4) // Disk number
  eocd.writeUInt16LE(0, 6) // Central dir start disk
  eocd.writeUInt16LE(filePaths.length, 8)
  eocd.writeUInt16LE(filePaths.length, 10)
  eocd.writeUInt32LE(centralDirSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // Comment length

  await writeFile(zipPath, Buffer.concat([...localParts, ...centralParts, eocd]))
}

await rm(out, { recursive: true, force: true })

// One self-contained script each: Firefox's background script can't load modules.
for (const name of ['background', 'popup', 'options']) {
  await build({
    configFile: false,
    root,
    logLevel: 'warn',
    build: {
      outDir: scripts,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: join(root, 'src', `${name}.ts`),
        formats: ['iife'],
        name: 'plexo',
        fileName: () => `${name}.js`
      }
    }
  })
}

const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf-8'))
// Chrome/Firefox extension versions require 1-4 dot-separated integers (strip any -rc.x suffix).
const extensionVersion = String(pkg.version ?? '1.0.0').replace(/-.*$/, '')

const base = {
  ...JSON.parse(await readFile(join(root, 'manifest.json'), 'utf-8')),
  version: extensionVersion
}

// One manifest per browser: given both background keys, Chrome reports the one it doesn't use as
// an error.
const manifests = {
  chrome: {
    ...base,
    // The first Chrome where every API this calls returns a promise (contextMenus.removeAll).
    minimum_chrome_version: '123',
    background: { service_worker: 'background.js' }
  },
  firefox: {
    ...base,
    background: { scripts: ['background.js'] },
    browser_specific_settings: {
      gecko: {
        id: 'plexo-ultra@amirwopi.github.io',
        strict_min_version: '121.0',
        // Everything goes to the local app on 127.0.0.1; nothing leaves the device.
        data_collection_permissions: { required: ['none'] }
      }
    }
  }
}

const packages = []
for (const [browser, manifest] of Object.entries(manifests)) {
  const dir = join(out, browser)
  await mkdir(dir, { recursive: true })
  await cp(scripts, dir, { recursive: true })
  for (const file of ['popup.html', 'options.html', 'ui.css']) {
    await cp(join(root, 'src', file), join(dir, file))
  }
  await cp(join(root, 'icons'), join(dir, 'icons'), { recursive: true })
  await cp(join(root, '../src/renderer/src/assets/fonts'), join(dir, 'fonts'), { recursive: true })
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  if (browser === 'chrome') {
    const zipPath = join(out, `plexo-ultra-extension-chrome-v${extensionVersion}.zip`)
    await createZipFromDir(dir, zipPath)
    packages.push(zipPath)
  } else if (browser === 'firefox') {
    const xpiPath = join(out, `plexo-ultra-extension-firefox-v${extensionVersion}.xpi`)
    const zipPath = join(out, `plexo-ultra-extension-firefox-v${extensionVersion}.zip`)
    await createZipFromDir(dir, xpiPath)
    await cp(xpiPath, zipPath)
    packages.push(xpiPath, zipPath)
  }
}

await rm(scripts, { recursive: true })
console.log(
  `Built Plexo Ultra v${extensionVersion} extensions (${Object.keys(manifests).join(' and ')}) into ${out}`
)
for (const file of packages) {
  console.log(`  package: ${relative(repoRoot, file)}`)
}
