import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const temp = await mkdtemp(join(tmpdir(), 'plexo-proxy-profiles-'))
const out = join(temp, 'proxyProfiles.mjs')
const stub = join(temp, 'electron.mjs')
await writeFile(
  stub,
  `export const app={getPath:()=>globalThis.__proxyTestPath}; export const safeStorage={isEncryptionAvailable:()=>globalThis.__proxySecure, getSelectedStorageBackend:()=>globalThis.__proxyBackend, encryptString:(s)=>{if(globalThis.__proxyEncryptFail)throw Error('encrypt secret '+s);return Buffer.from('cipher:'+Buffer.from(s).toString('base64'))}, decryptString:(b)=>{if(globalThis.__proxyDecryptFail)throw Error('decrypt secret'); const s=b.toString(); if(!s.startsWith('cipher:'))throw Error('bad cipher'); return Buffer.from(s.slice(7),'base64').toString()}}`
)
try {
  await build({
    entryPoints: ['src/main/proxyProfiles.ts'],
    outfile: out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    alias: { electron: stub }
  })
  process.env.NODE_ENV = 'test'
  globalThis.__proxyTestPath = join(temp, 'data')
  globalThis.__proxySecure = true
  globalThis.__proxyBackend = 'gnome_libsecret'
  const api = await import(pathToFileURL(out).href)
  const adapter = {
    userDataPath: () => globalThis.__proxyTestPath,
    secureStorageAvailable: () => globalThis.__proxySecure,
    encrypt: (s) => {
      if (globalThis.__proxyEncryptFail) throw Error(`encrypt ${s}`)
      return `cipher:${Buffer.from(s).toString('base64')}`
    },
    decrypt: (s) => {
      if (globalThis.__proxyDecryptFail) throw Error('secret decode')
      if (!s.startsWith('cipher:')) throw Error('bad cipher')
      return Buffer.from(s.slice(7), 'base64').toString()
    }
  }
  api.setProxyProfileStorageForTests(adapter)
  const base = { type: 'http', host: 'proxy.example', port: 3128, enabled: true }
  await test('validation accepts all proxy protocols and rejects malformed endpoints', async () => {
    for (const type of ['http', 'https', 'socks4', 'socks5']) {
      assert.deepEqual(api.validateProxyProfileInput({ ...base, type }), { valid: true })
    }
    assert.deepEqual(
      api.validateProxyProfileInput({ ...base, type: 'socks5', host: '2001:db8::1', port: 1080 }),
      { valid: true }
    )
    assert.deepEqual(
      api.validateProxyProfileInput({ ...base, type: 'socks5', host: '[2001:db8::1]', port: 1080 }),
      { valid: true }
    )
    for (const patch of [
      { host: 'https://proxy' },
      { host: 'a b' },
      { port: 0 },
      { port: 65536 },
      { port: 1.5 },
      { host: '-bad.example' },
      { type: 'ftp' }
    ])
      assert.throws(() => api.validateProxyProfileInput({ ...base, ...patch }))
  })
  await test('bracketed IPv6 proxy hosts are stored without brackets', async () => {
    const saved = await api.saveProxyProfile({
      ...base,
      type: 'socks5',
      host: '[2001:db8::1]',
      port: 1080
    })
    assert.equal(saved.host, '2001:db8::1')
    await api.deleteProxyProfile(saved.id)
  })
  let first
  await test('CRUD, multiple profiles, redaction, credential retention/replacement and deletion', async () => {
    first = await api.saveProxyProfile({
      ...base,
      name: 'Primary',
      username: 'alice',
      password: 'secret-one'
    })
    const second = await api.saveProxyProfile({
      ...base,
      type: 'socks5',
      host: 'localhost',
      port: 1080
    })
    assert.notEqual(first.id, second.id)
    assert.equal(first.hasPassword, true)
    assert.equal(JSON.stringify(await api.listProxyProfiles()).includes('secret-one'), false)
    const saved = await readFile(join(globalThis.__proxyTestPath, 'proxy-profiles.json'), 'utf8')
    assert.equal(saved.includes('secret-one'), false)
    const updated = await api.saveProxyProfile({
      ...base,
      id: first.id,
      name: 'Renamed',
      username: 'alice'
    })
    assert.equal(updated.hasPassword, true)
    assert.equal((await api.resolveProxyProfile(first.id)).password, 'secret-one')
    await api.saveProxyProfile({ ...base, id: first.id, username: 'alice', password: 'secret-two' })
    assert.equal((await api.resolveProxyProfile(first.id)).password, 'secret-two')
    await api.deleteProxyProfile(second.id)
    assert.deepEqual(
      (await api.listProxyProfiles()).map((p) => p.id),
      [first.id]
    )
  })
  await test('secure storage unavailable and encryption/decryption failures fail closed without secret leakage', async () => {
    globalThis.__proxySecure = false
    await assert.rejects(
      api.saveProxyProfile({ ...base, username: 'u', password: 's' }),
      /Secure credential storage/
    )
    globalThis.__proxySecure = true
    globalThis.__proxyEncryptFail = true
    await assert.rejects(
      api.saveProxyProfile({ ...base, username: 'u', password: 'hidden-value' }),
      (error) => !error.message.includes('hidden-value')
    )
    globalThis.__proxyEncryptFail = false
    await api.saveProxyProfile({ ...base, id: first.id, username: 'alice', password: 'secret-two' })
    globalThis.__proxyDecryptFail = true
    await assert.rejects(
      api.resolveProxyProfile(first.id),
      (error) => !error.message.includes('secret-two')
    )
    globalThis.__proxyDecryptFail = false
  })
  await test('orphan secret-only data is rejected instead of silently discarded', async () => {
    const orphanDir = join(temp, 'orphan-only')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(orphanDir, { recursive: true })
    globalThis.__proxyTestPath = orphanDir
    api.setProxyProfileStorageForTests({ ...adapter, userDataPath: () => orphanDir })
    await writeFile(
      join(orphanDir, 'proxy-profile-secrets.json'),
      JSON.stringify({ orphan: { ciphertext: 'opaque', username: 'u' } })
    )
    await assert.rejects(api.listProxyProfiles(), /without its metadata/)
  })
  await test('corrupt database is preserved and does not become an empty configuration', async () => {
    const file = join(globalThis.__proxyTestPath, 'proxy-profiles.json')
    await writeFile(file, '{truncated')
    await assert.rejects(api.listProxyProfiles(), /corrupt/)
    assert.equal(await readFile(file, 'utf8'), '{truncated')
  })
  await test('legacy plaintext credentials are rejected and never written to the new database', async () => {
    const legacyPlain = join(temp, 'legacy-plaintext')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(legacyPlain, { recursive: true })
    globalThis.__proxyTestPath = legacyPlain
    api.setProxyProfileStorageForTests({ ...adapter, userDataPath: () => legacyPlain })
    const id = 'b1f2f25c-6907-4bdb-98c4-a6c93b0a3242'
    const original = JSON.stringify([
      {
        id,
        name: 'Clear',
        type: 'http',
        host: 'proxy.example',
        port: 8080,
        username: 'alice',
        password: 'plaintext-secret-value',
        hasPassword: false,
        enabled: true,
        createdAt: 1,
        updatedAt: 1
      }
    ])
    await writeFile(join(legacyPlain, 'proxy-profiles.json'), original)
    await assert.rejects(api.listProxyProfiles(), /plaintext/i)
    // The legacy file is preserved untouched, and no migrated versioned database was written.
    const after = await readFile(join(legacyPlain, 'proxy-profiles.json'), 'utf8')
    assert.equal(after, original)
    assert.equal(Array.isArray(JSON.parse(after)), true)
  })
  await test('legacy encrypted two-file data migrates; orphan secret records are discarded', async () => {
    const legacy = join(temp, 'legacy')
    globalThis.__proxyTestPath = legacy
    api.setProxyProfileStorageForTests({ ...adapter, userDataPath: () => legacy })
    await import('node:fs/promises').then(({ mkdir }) => mkdir(legacy, { recursive: true }))
    const id = 'a0f2f25c-6907-4bdb-98c4-a6c93b0a3242'
    await writeFile(
      join(legacy, 'proxy-profiles.json'),
      JSON.stringify([
        {
          id,
          name: 'Old',
          type: 'http',
          host: 'proxy.example',
          port: 8080,
          username: 'old',
          hasPassword: true,
          enabled: true,
          createdAt: 1,
          updatedAt: 1
        }
      ])
    )
    await writeFile(
      join(legacy, 'proxy-profile-secrets.json'),
      JSON.stringify({
        [id]: {
          ciphertext: `cipher:${Buffer.from('oldpass').toString('base64')}`,
          username: 'old'
        },
        orphan: { ciphertext: 'cipher:orphan', username: 'x' }
      })
    )
    assert.equal((await api.resolveProxyProfile(id)).password, 'oldpass')
    assert.equal(
      await import('node:fs/promises').then(({ stat }) =>
        stat(join(legacy, 'proxy-profile-secrets.json')).then(
          () => true,
          () => false
        )
      ),
      false
    )
  })
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}
