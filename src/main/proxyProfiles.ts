import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import type { ProxyProfileInput, ProxyProfileSummary, ResolvedProxyProfile } from '../shared/types'
import { readJson, updateJson } from './jsonFile'

type ProfileMetadata = ProxyProfileSummary
type SecretRecord = Record<string, { ciphertext: string; username: string }>
type Storage = {
  userDataPath: () => string
  secureStorageAvailable: () => boolean
  encrypt: (value: string) => string
  decrypt: (value: string) => string
}

const storage: Storage = {
  userDataPath: () => app.getPath('userData'),
  secureStorageAvailable: () =>
    safeStorage.isEncryptionAvailable() &&
    !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
  encrypt: (value) => safeStorage.encryptString(value).toString('base64'),
  decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64'))
}

const metadataPath = (): string => join(storage.userDataPath(), 'proxy-profiles.json')
const secretsPath = (): string => join(storage.userDataPath(), 'proxy-profile-secrets.json')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(message: string): never {
  throw new Error(message)
}

function cleanInput(
  value: unknown,
  requireId = false
): Omit<ProxyProfileInput, 'password'> & { password?: string } {
  if (!record(value)) return fail('Invalid proxy profile.')
  const allowed = new Set(['id', 'name', 'type', 'host', 'port', 'username', 'password', 'enabled'])
  if (Object.keys(value).some((key) => !allowed.has(key)))
    return fail('Invalid proxy profile fields.')
  const id = value.id
  if (
    (requireId && (typeof id !== 'string' || !UUID.test(id))) ||
    (id !== undefined && (typeof id !== 'string' || !UUID.test(id)))
  ) {
    return fail('Invalid proxy profile ID.')
  }
  if (value.type !== 'http' && value.type !== 'socks5') return fail('Choose HTTP or SOCKS5.')
  if (typeof value.host !== 'string') return fail('Enter a proxy host.')
  const host = value.host.trim()
  if (!host || host.length > 253 || /[\s/@?#]/.test(host) || host.includes('://'))
    return fail('Enter a valid proxy host.')
  const hostname = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  const net = isIP(hostname)
  if (
    !net &&
    !/^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/.test(
      host
    )
  ) {
    return fail('Enter a valid proxy host.')
  }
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
  if (username && password === '' && !id) return fail('Enter a password for this username.')
  if (password && !username) return fail('Enter a username for this password.')
  return {
    ...(id ? { id: id as string } : {}),
    ...(typeof value.name === 'string' && value.name.trim() ? { name: value.name.trim() } : {}),
    type: value.type,
    host,
    port: value.port as number,
    ...(username ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    enabled: value.enabled
  }
}

async function readMetadata(): Promise<ProfileMetadata[]> {
  const value = await readJson(metadataPath())
  if (!Array.isArray(value)) return []
  return value.filter(
    (item): item is ProfileMetadata =>
      record(item) &&
      typeof item.id === 'string' &&
      UUID.test(item.id) &&
      (item.type === 'http' || item.type === 'socks5') &&
      typeof item.host === 'string' &&
      Number.isInteger(item.port) &&
      typeof item.enabled === 'boolean' &&
      Number.isFinite(item.createdAt) &&
      Number.isFinite(item.updatedAt) &&
      typeof item.hasPassword === 'boolean'
  )
}

async function readSecrets(): Promise<SecretRecord> {
  const value = await readJson(secretsPath())
  return record(value) ? (value as SecretRecord) : {}
}

export function validateProxyProfileInput(input: unknown): { valid: true } {
  cleanInput(input)
  return { valid: true }
}

function requireSecureStorage(): void {
  if (!storage.secureStorageAvailable())
    throw new Error(
      'Secure credential storage is unavailable. Configure the operating-system keychain and try again.'
    )
}

export async function listProxyProfiles(): Promise<ProxyProfileSummary[]> {
  return (await readMetadata()).map(
    ({ id, name, type, host, port, username, hasPassword, enabled, createdAt, updatedAt }) => ({
      id,
      ...(name ? { name } : {}),
      type,
      host,
      port,
      ...(username ? { username } : {}),
      hasPassword,
      enabled,
      createdAt,
      updatedAt
    })
  )
}

export async function saveProxyProfile(input: unknown): Promise<ProxyProfileSummary> {
  const clean = cleanInput(input)
  requireSecureStorage()
  const current = await readMetadata()
  const existing = clean.id ? current.find((profile) => profile.id === clean.id) : undefined
  if (clean.id && !existing) throw new Error('Proxy profile was not found.')
  const id = existing?.id ?? randomUUID()
  const secrets = await readSecrets()
  let secret = secrets[id]
  if (clean.password === '') secret = undefined
  else if (clean.password !== undefined)
    secret = { ciphertext: storage.encrypt(clean.password), username: clean.username! }
  else if (secret && clean.username !== secret.username)
    throw new Error('Enter the password again when changing the username.')
  const now = Date.now()
  const profile: ProfileMetadata = {
    id,
    ...(clean.name ? { name: clean.name } : {}),
    type: clean.type,
    host: clean.host,
    port: clean.port,
    ...(clean.username ? { username: clean.username } : {}),
    hasPassword: Boolean(secret),
    enabled: clean.enabled,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }
  const next = [...current.filter((item) => item.id !== id), profile]
  // Save encrypted credentials first; metadata is committed only after credential persistence succeeds.
  await updateJson(secretsPath(), (saved) => {
    const result = record(saved) ? ({ ...saved } as SecretRecord) : {}
    if (secret) result[id] = secret
    else delete result[id]
    return result
  })
  await updateJson(metadataPath(), () => next)
  return profile
}

export async function deleteProxyProfile(id: unknown): Promise<void> {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid proxy profile ID.')
  const current = await readMetadata()
  if (!current.some((profile) => profile.id === id)) throw new Error('Proxy profile was not found.')
  await updateJson(secretsPath(), (saved) => {
    const result = record(saved) ? ({ ...saved } as SecretRecord) : {}
    delete result[id]
    return result
  })
  await updateJson(metadataPath(), (saved) =>
    Array.isArray(saved) ? saved.filter((item) => !record(item) || item.id !== id) : []
  )
}

/** Resolve only in main; callers receive credentials and must never return this object to renderer IPC. */
export async function resolveProxyProfile(id: unknown): Promise<ResolvedProxyProfile> {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('Invalid proxy profile ID.')
  const profile = (await readMetadata()).find((item) => item.id === id)
  if (!profile) throw new Error('Proxy profile was not found.')
  if (!profile.enabled) throw new Error('Proxy profile is disabled.')
  requireSecureStorage()
  const secret = (await readSecrets())[id]
  if (profile.hasPassword && !secret)
    throw new Error('Saved proxy credentials are unavailable. Re-enter the password.')
  if (!secret) return { ...profile }
  try {
    const password = storage.decrypt(secret.ciphertext)
    if (!password || secret.username !== profile.username) throw new Error('Credential mismatch')
    return { ...profile, password }
  } catch {
    throw new Error('Saved proxy credentials could not be decrypted. Re-enter the password.')
  }
}
