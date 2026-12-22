import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import type {
  ProxyConfig,
  ProxyProfileInput,
  ProxyProfileSummary,
  ProxyProfileTestResult,
  ProxyType,
  ResolvedProxyProfile
} from '../shared/types'
import { createProxyConnection } from './network/proxyTunnel'

interface StoredProfile extends ProxyProfileSummary {
  encryptedPassword?: string
}
interface Database {
  version: 1
  profiles: StoredProfile[]
}
interface StorageAdapter {
  userDataPath(): string
  secureStorageAvailable(): boolean
  encrypt(value: string): string
  decrypt(value: string): string
  [key: string]: unknown
}
const storage: StorageAdapter = {
  userDataPath: () => app.getPath('userData'),
  secureStorageAvailable: () => {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false
      if (process.platform !== 'linux') return true
      return ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(
        safeStorage.getSelectedStorageBackend()
      )
    } catch {
      return false
    }
  },
  encrypt: (value) => safeStorage.encryptString(value).toString('base64'),
  decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64'))
}
export function setProxyProfileStorageForTests(adapter: StorageAdapter): void {
  if (process.env.NODE_ENV !== 'test' && !process.env.PLEXO_TEST) {
    throw new Error('Proxy profile test storage can only be configured in tests.')
  }
  Object.assign(storage, adapter)
  writeQueue = Promise.resolve()
}

const dbPath = (): string => join(storage.userDataPath(), 'proxy-profiles.json')
const legacySecretsPath = (): string => join(storage.userDataPath(), 'proxy-profile-secrets.json')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PROXY_TYPES: readonly ProxyType[] = ['http', 'https', 'socks4', 'socks5']
let writeQueue: Promise<void> = Promise.resolve()

function isProxyType(value: unknown): value is ProxyType {
  return typeof value === 'string' && (PROXY_TYPES as readonly string[]).includes(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function fail(message: string): never {
  throw new Error(message)
}

function cleanInput(value: unknown): ProxyProfileInput {
  if (!record(value)) return fail('Invalid proxy profile.')
  const allowed = new Set(['id', 'name', 'type', 'host', 'port', 'username', 'password', 'enabled'])
  if (Object.keys(value).some((key) => !allowed.has(key)))
    return fail('Invalid proxy profile fields.')
  if (value.id !== undefined && (typeof value.id !== 'string' || !UUID.test(value.id)))
    return fail('Invalid proxy profile ID.')
  if (!isProxyType(value.type)) return fail('Choose HTTP, HTTPS, SOCKS4 or SOCKS5.')
  if (typeof value.host !== 'string') return fail('Enter a proxy host.')
  const rawHost = value.host.trim()
  const bracketed = rawHost.startsWith('[') && rawHost.endsWith(']')
  const literal = bracketed ? rawHost.slice(1, -1) : rawHost
  const validName =
    /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/.test(
      rawHost
    )
  if (
    !rawHost ||
    rawHost.length > 253 ||
    /[\s/@?#]/.test(rawHost) ||
    rawHost.includes('://') ||
    (!isIP(literal) && !validName)
  )
    return fail('Enter a valid proxy host.')
  // Store IPv6 literals canonically without URL brackets; connector code handles plain addresses.
  const host = isIP(literal) === 6 ? literal : rawHost
  if (!Number.isInteger(value.port) || (value.port as number) < 1 || (value.port as number) > 65535)
    return fail('Port must be between 1 and 65535.')
  if (typeof value.enabled !== 'boolean') return fail('Choose whether the profile is enabled.')
  if (value.name !== undefined && (typeof value.name !== 'string' || value.name.trim().length > 80))
    return fail('Profile name must be 80 characters or fewer.')
  if (
    value.username !== undefined &&
    (typeof value.username !== 'string' || value.username.length > 512)
  )
    return fail('Invalid proxy username.')
  if (
    value.password !== undefined &&
    (typeof value.password !== 'string' || value.password.length > 4096)
  )
    return fail('Invalid proxy password.')
  const username =
    typeof value.username === 'string' && value.username.length ? value.username : undefined
  const password = typeof value.password === 'string' ? value.password : undefined
  if (password && !username) return fail('Enter a username for this password.')
  return {
    ...(typeof value.id === 'string' ? { id: value.id } : {}),
    ...(typeof value.name === 'string' && value.name.trim() ? { name: value.name.trim() } : {}),
    type: value.type,
    host,
    port: value.port as number,
    ...(username ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    enabled: value.enabled
  }
}
export function validateProxyProfileInput(input: unknown): { valid: true } {
  cleanInput(input)
  return { valid: true }
}

function safeSummary(profile: StoredProfile): ProxyProfileSummary {
  return {
    id: profile.id,
    ...(profile.name ? { name: profile.name } : {}),
    type: profile.type,
    host: profile.host,
    port: profile.port,
    ...(profile.username ? { username: profile.username } : {}),
    hasPassword: profile.hasPassword,
    enabled: profile.enabled,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt
  }
}
function isStoredProfile(value: unknown): value is StoredProfile {
  return (
    record(value) &&
    !Object.hasOwn(value, 'password') &&
    !Object.hasOwn(value, 'sealedPassword') &&
    typeof value.id === 'string' &&
    UUID.test(value.id) &&
    isProxyType(value.type) &&
    typeof value.host === 'string' &&
    Number.isInteger(value.port) &&
    (value.port as number) >= 1 &&
    (value.port as number) <= 65535 &&
    typeof value.enabled === 'boolean' &&
    typeof value.hasPassword === 'boolean' &&
    Number.isFinite(value.createdAt) &&
    Number.isFinite(value.updatedAt) &&
    (value.name === undefined || typeof value.name === 'string') &&
    (value.username === undefined || typeof value.username === 'string') &&
    (value.encryptedPassword === undefined || typeof value.encryptedPassword === 'string')
  )
}
function parseDatabase(value: unknown): Database {
  if (
    !record(value) ||
    value.version !== 1 ||
    !Array.isArray(value.profiles) ||
    !value.profiles.every(isStoredProfile)
  ) {
    throw new Error(
      'Proxy profile storage is corrupt or unsupported; existing data was not changed.'
    )
  }
  const ids = new Set(value.profiles.map((profile) => profile.id))
  if (
    ids.size !== value.profiles.length ||
    value.profiles.some((profile) => profile.hasPassword !== Boolean(profile.encryptedPassword))
  ) {
    throw new Error('Proxy profile storage is inconsistent; existing data was not changed.')
  }
  return value as unknown as Database
}

async function readDatabase(): Promise<Database> {
  try {
    const text = await readFile(dbPath(), 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('Proxy profile storage is corrupt; existing data was not changed.')
    }
    if (Array.isArray(parsed)) return migrateLegacy(parsed)
    return parseDatabase(parsed)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  try {
    await readFile(legacySecretsPath())
    throw new Error(
      'Proxy credential storage exists without its metadata; existing data was not changed.'
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return { version: 1, profiles: [] }
}

/** Migration accepts only the previous metadata format and encrypted secret file. It never imports plaintext credentials. */
async function migrateLegacy(rawMetadata: unknown): Promise<Database> {
  // The incomplete Phase 2 format used proxy-profiles.json as a bare array.
  if (!Array.isArray(rawMetadata))
    throw new Error('Legacy proxy profile metadata is unsupported; existing data was not changed.')
  let legacySecrets: unknown = {}
  try {
    legacySecrets = JSON.parse(await readFile(legacySecretsPath(), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('Legacy proxy credentials are corrupt; existing data was not changed.')
  }
  if (!record(legacySecrets))
    throw new Error('Legacy proxy credentials are invalid; existing data was not changed.')
  const profiles: StoredProfile[] = []
  for (const raw of rawMetadata) {
    if (!record(raw) || Object.hasOwn(raw, 'password') || Object.hasOwn(raw, 'sealedPassword')) {
      throw new Error(
        'Legacy proxy profile contains plaintext credentials; plaintext credentials are not imported and existing data was not changed.'
      )
    }
    if (!isStoredProfile(raw))
      throw new Error('Legacy proxy profile metadata is invalid; existing data was not changed.')
    const secret = legacySecrets[raw.id]
    if (secret !== undefined && !raw.hasPassword) {
      throw new Error('Legacy proxy credentials are inconsistent; existing data was not changed.')
    }
    if (raw.hasPassword && !storage.secureStorageAvailable()) {
      throw new Error(
        'Secure credential storage is unavailable; legacy credentials were not migrated.'
      )
    }
    if (raw.hasPassword && secret === undefined) {
      // Retain non-secret metadata but make credential loss explicit; the user must re-enter
      // both username and password instead of silently trusting a partial credential.
      profiles.push({
        id: raw.id,
        ...(raw.name ? { name: raw.name } : {}),
        type: raw.type,
        host: raw.host,
        port: raw.port,
        hasPassword: false,
        enabled: raw.enabled,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt
      })
      continue
    }
    if (
      raw.hasPassword &&
      (!record(secret) ||
        typeof secret.ciphertext !== 'string' ||
        typeof secret.username !== 'string')
    ) {
      // Preserve source data and stop migration when the record exists but is malformed.
      throw new Error('Legacy proxy credentials are inconsistent; existing data was not changed.')
    }
    if (
      secret !== undefined &&
      (!record(secret) || typeof secret.ciphertext !== 'string' || secret.username !== raw.username)
    ) {
      throw new Error('Legacy proxy credentials are inconsistent; existing data was not changed.')
    }
    // Copy only known fields so unknown legacy properties (including clear-text secrets) can
    // never ride along into the authoritative database.
    profiles.push({
      id: raw.id,
      ...(raw.name ? { name: raw.name } : {}),
      type: raw.type,
      host: raw.host,
      port: raw.port,
      ...(raw.username ? { username: raw.username } : {}),
      hasPassword: raw.hasPassword,
      enabled: raw.enabled,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      ...(secret ? { encryptedPassword: secret.ciphertext as string } : {})
    })
  }
  const db = parseDatabase({ version: 1, profiles })
  await writeDatabase(db)
  // The committed single-file database is now authoritative; discard legacy encrypted orphan records.
  await rm(legacySecretsPath(), { force: true }).catch(() => {})
  return db
}

async function writeDatabase(database: Database): Promise<void> {
  const path = dbPath()
  const dir = storage.userDataPath()
  await mkdir(dir, { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temp, 'wx', 0o600)
    await handle.writeFile(JSON.stringify(database, null, 2), 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    try {
      await chmod(temp, 0o600)
    } catch {
      /* Windows ACLs do not map to POSIX mode bits. */
    }
    await rename(temp, path)
    // Persist the directory entry where the platform allows opening/syncing directories.
    try {
      const directory = await open(dir, 'r')
      try {
        await directory.sync()
      } finally {
        await directory.close()
      }
    } catch {
      /* Windows does not support syncing directory handles this way. */
    }
    try {
      await chmod(path, 0o600)
    } catch {
      /* Best effort where chmod is supported. */
    }
  } catch (error) {
    await handle?.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}
async function updateDatabase(change: (database: Database) => Database): Promise<Database> {
  const next = writeQueue
    .catch(() => {})
    .then(async () => {
      const database = change(await readDatabase())
      await writeDatabase(database)
      return database
    })
  writeQueue = next.then(
    () => {},
    () => {}
  )
  return next
}
function requireSecureStorage(): void {
  if (!storage.secureStorageAvailable())
    throw new Error(
      'Secure credential storage is unavailable. Configure the operating-system keychain and try again.'
    )
}

export async function listProxyProfiles(): Promise<ProxyProfileSummary[]> {
  return (await readDatabase()).profiles.map(safeSummary)
}
export async function saveProxyProfile(input: unknown): Promise<ProxyProfileSummary> {
  const clean = cleanInput(input)
  let result!: StoredProfile
  await updateDatabase((database) => {
    const old = clean.id ? database.profiles.find((profile) => profile.id === clean.id) : undefined
    if (clean.id && !old) throw new Error('Proxy profile was not found.')
    if (old?.hasPassword && !old.encryptedPassword) {
      throw new Error('Saved proxy credentials are unavailable. Delete or recreate this profile.')
    }
    if (clean.username || clean.password) requireSecureStorage()
    const id = old?.id ?? randomUUID()
    let encryptedPassword = old?.encryptedPassword
    let username = clean.username
    if (clean.password !== undefined) {
      if (clean.password === '') {
        if (username && !old?.encryptedPassword) {
          throw new Error('Enter a password for this username.')
        }
        encryptedPassword = undefined
        username = undefined
      } else {
        if (!username) throw new Error('Enter a username for this password.')
        try {
          encryptedPassword = storage.encrypt(clean.password)
        } catch {
          throw new Error('Proxy credentials could not be secured; profile was not saved.')
        }
      }
    } else if (old?.encryptedPassword) {
      if (clean.username !== old.username)
        throw new Error('Enter the password again when changing the username.')
      username = old.username
    } else if (old?.hasPassword && !old.encryptedPassword) {
      throw new Error('Saved proxy credentials are unavailable. Delete or recreate this profile.')
    }
    if (username && !encryptedPassword) throw new Error('Enter a password for this username.')
    const now = Date.now()
    result = {
      id,
      ...(clean.name ? { name: clean.name } : {}),
      type: clean.type,
      host: clean.host,
      port: clean.port,
      ...(username ? { username } : {}),
      hasPassword: Boolean(encryptedPassword),
      enabled: clean.enabled,
      createdAt: old?.createdAt ?? now,
      updatedAt: now,
      ...(encryptedPassword ? { encryptedPassword } : {})
    }
    return {
      version: 1,
      profiles: [...database.profiles.filter((profile) => profile.id !== id), result]
    }
  })
  return safeSummary(result)
}
export async function deleteProxyProfile(id: unknown): Promise<void> {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid proxy profile ID.')
  await updateDatabase((database) => {
    if (!database.profiles.some((profile) => profile.id === id))
      throw new Error('Proxy profile was not found.')
    return { version: 1, profiles: database.profiles.filter((profile) => profile.id !== id) }
  })
}
/** Main-process only. Never return this object through renderer IPC. */
export async function resolveProxyProfile(
  id: unknown,
  options?: { allowDisabled?: boolean }
): Promise<ResolvedProxyProfile> {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid proxy profile ID.')
  const profile = (await readDatabase()).profiles.find((item) => item.id === id)
  if (!profile) throw new Error('Proxy profile was not found.')
  if (!options?.allowDisabled && !profile.enabled) throw new Error('Proxy profile is disabled.')
  if (!profile.encryptedPassword) return safeSummary(profile)
  requireSecureStorage()
  try {
    const password = storage.decrypt(profile.encryptedPassword)
    if (!password) throw new Error('empty secret')
    return { ...safeSummary(profile), password }
  } catch {
    throw new Error('Saved proxy credentials could not be decrypted. Re-enter the password.')
  }
}

const TEST_TARGET_HOST = '149.154.167.91'
const TEST_TARGET_PORT = 443
const TEST_TIMEOUT_MS = 8_000

/** Tests whether a saved proxy profile completes a real tunnel handshake to Telegram DC4.
 * Runs strictly in the main process so decrypted credentials never cross IPC or appear in results. */
export async function testProxyProfile(id: unknown): Promise<ProxyProfileTestResult> {
  const startedAt = Date.now()
  let resolved: ResolvedProxyProfile
  try {
    resolved = await resolveProxyProfile(id, { allowDisabled: true })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid proxy profile.' }
  }
  const proxy: ProxyConfig = {
    enabled: true,
    type: resolved.type,
    host: resolved.host,
    port: resolved.port,
    ...(resolved.username ? { username: resolved.username } : {}),
    ...(resolved.password !== undefined ? { password: resolved.password } : {}),
    id: resolved.id,
    ...(resolved.name ? { name: resolved.name } : {})
  }
  const abort = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
  }, TEST_TIMEOUT_MS)
  timer.unref?.()
  try {
    const socket = await createProxyConnection(
      undefined,
      TEST_TARGET_HOST,
      TEST_TARGET_PORT,
      false,
      proxy,
      undefined,
      abort.signal
    )
    socket.destroy()
    return { ok: true, latencyMs: Math.max(1, Date.now() - startedAt) }
  } catch (error) {
    if (timedOut) {
      return {
        ok: false,
        error: `Timed out connecting through ${resolved.type.toUpperCase()} ${resolved.host}:${resolved.port}`
      }
    }
    const raw = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      error: raw.replace(/password[^\n]*/gi, 'password [redacted]')
    }
  } finally {
    clearTimeout(timer)
  }
}
