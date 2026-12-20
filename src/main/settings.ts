import { rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { app, nativeTheme, safeStorage } from 'electron'
import {
  DOWNLOADS_AT_ONCE,
  type AppSettings,
  type NetworkPreference,
  type NetworkPreferences,
  type ProxyConfig,
  type ProxyType,
  type ThemeSource
} from '../shared/types'
import { readJson, updateJson } from './jsonFile'
import { DEFAULT_DOWNLOAD_SCHEDULE, validSchedule } from '../shared/downloadSchedule'
import { carryOverDevicePreferences } from '../shared/networkPreferences'
import { sameProxyEndpoint } from '../shared/proxy'

function settingsPath(): string {
  return join(app.getPath('userData'), 'app-settings.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const VALID_PROXY_TYPES: readonly ProxyType[] = ['http', 'https', 'socks4', 'socks5']

/** A proxy as app-settings.json keeps it: its password sealed with the computer's keychain, as
 * the news server's is (see nzb/usenetServer.ts). A file saved before passwords were sealed has
 * `password` in the clear instead; sealProxyPasswords seals it at the next launch, and any save
 * does too. */
type SavedProxy = ProxyConfig & { sealedPassword?: string }

/** Proxy passwords without a keychain stay in memory until Plexo quits. Keys identify a
 * credential slot, not a network or URL, so separate settings cannot accidentally share secrets. */
const inMemory = new Map<string, string>()

/** As for the news server's password: never written in the clear, and on Linux without a
 * keyring (where safeStorage falls back to a fixed key), not written at all. */
export function canSealPasswords(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false
  return !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
}

function seal(password: string): string | undefined {
  if (!canSealPasswords()) return undefined
  try {
    return safeStorage.encryptString(password).toString('base64')
  } catch {
    // The keychain refused: kept for this session instead.
    return undefined
  }
}

function unseal(sealed: string): string | undefined {
  if (!canSealPasswords()) return undefined
  try {
    return safeStorage.decryptString(Buffer.from(sealed, 'base64'))
  } catch {
    // Sealed by another keychain (a restored profile, say): it has to be entered again. It
    // stays saved meanwhile, for a session that can still open it.
    return undefined
  }
}

function sanitizeProxyConfig(value: unknown): SavedProxy | undefined {
  if (!isRecord(value)) return undefined
  const enabled = typeof value.enabled === 'boolean' ? value.enabled : false
  const type =
    typeof value.type === 'string' && (VALID_PROXY_TYPES as readonly string[]).includes(value.type)
      ? (value.type as ProxyType)
      : 'http'
  const host = typeof value.host === 'string' ? value.host.trim() : ''
  const port =
    typeof value.port === 'number' &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535
      ? value.port
      : 8080
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : undefined
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, 100) : undefined
  const username =
    typeof value.username === 'string' && value.username.length > 0 ? value.username : undefined
  const password =
    typeof value.password === 'string' && value.password.length > 0 ? value.password : undefined
  const sealedPassword =
    typeof value.sealedPassword === 'string' && value.sealedPassword.length > 0
      ? value.sealedPassword
      : undefined

  return {
    enabled,
    type,
    host,
    port,
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(sealedPassword ? { sealedPassword } : {})
  }
}

function proxyCredentialKey(id: string): string {
  return `network:${id}`
}

/** Maps every proxy in settings without exposing or duplicating credential-handling rules. */
function mapAllProxies(
  settings: AppSettings,
  change: (proxy: SavedProxy, key: string) => ProxyConfig
): AppSettings {
  return {
    ...settings,
    ...(settings.networkPreferences && {
      networkPreferences: Object.fromEntries(
        Object.entries(settings.networkPreferences).map(([id, preference]) => [
          id,
          preference.proxy
            ? { ...preference, proxy: change(preference.proxy, proxyCredentialKey(id)) }
            : preference
        ])
      )
    })
  }
}

/** As the main process uses it: passwords unsealed for connections. */
function unsealSettings(settings: AppSettings): AppSettings {
  return mapAllProxies(settings, ({ sealedPassword, password, ...proxy }, key) => {
    const known = inMemory.get(key) ?? (sealedPassword ? unseal(sealedPassword) : password)
    return {
      ...proxy,
      ...(known ? { password: known } : {}),
      ...(known || sealedPassword ? { hasPassword: true } : {})
    }
  })
}

/** What the window may see: whether there's a password, never the password itself. */
export function settingsForWindow(settings: AppSettings): AppSettings {
  return mapAllProxies(settings, ({ password, sealedPassword, ...proxy }) => {
    void sealedPassword
    return {
      ...proxy,
      password: undefined,
      hasPassword: Boolean(password || sealedPassword || proxy.hasPassword)
    }
  })
}

/** A password from before it was sealed, sealed now where the keychain is usable. */
function sealedFromClear({ password, ...proxy }: SavedProxy): SavedProxy {
  const sealedPassword = password ? seal(password) : undefined
  return sealedPassword ? { ...proxy, sealedPassword } : { ...proxy, ...(password && { password }) }
}

/** The settings as the file keeps them: no proxy password in the clear that can be sealed. */
function passwordsSealed(settings: AppSettings): AppSettings {
  return mapAllProxies(settings, sealedFromClear)
}

/** Preserve a saved secret only when the proxy endpoint and username are unchanged. */
function keepProxyPassword(
  sent: unknown,
  saved: SavedProxy | undefined,
  key: string
): Record<string, unknown> | undefined {
  const next = sanitizeProxyConfig(sent)
  if (!next) {
    inMemory.delete(key)
    return undefined
  }
  const fields: Record<string, unknown> = {
    ...next,
    password: undefined,
    sealedPassword: undefined
  }
  const raw = isRecord(sent) ? sent : {}
  if (typeof raw.password === 'string' && raw.password !== '') {
    const sealedPassword = seal(raw.password)
    if (sealedPassword) {
      inMemory.delete(key)
      fields.sealedPassword = sealedPassword
    } else {
      inMemory.set(key, raw.password)
      fields.hasPassword = true
    }
  } else if (raw.password === undefined && saved && sameProxyEndpoint(saved, next)) {
    if (saved.sealedPassword) fields.sealedPassword = saved.sealedPassword
    else if (saved.password) fields.password = saved.password
    else if (inMemory.has(key)) fields.hasPassword = true
  } else {
    inMemory.delete(key)
  }
  return fields
}

/** Merges renderer network-proxy credentials into saved settings without ever writing a newly
 * entered password in cleartext. Password retention is scoped to one network id and endpoint. */
function withSavedProxyPasswords(sent: unknown, saved: AppSettings): unknown {
  if (!isRecord(sent)) return sent
  const result = { ...sent }
  if (!('networkPreferences' in sent)) return result

  const preferences = isRecord(sent.networkPreferences) ? sent.networkPreferences : {}
  const oldPreferences = saved.networkPreferences ?? {}
  const nextPreferences: Record<string, unknown> = {}
  const liveKeys = new Set<string>()
  for (const [id, value] of Object.entries(preferences)) {
    if (!isRecord(value) || !('proxy' in value)) {
      nextPreferences[id] = value
      continue
    }
    const key = proxyCredentialKey(id)
    liveKeys.add(key)
    const previous = oldPreferences[id]?.proxy as SavedProxy | undefined
    const proxy = keepProxyPassword(value.proxy, previous, key)
    nextPreferences[id] = { ...value, ...(proxy ? { proxy } : { proxy: undefined }) }
  }
  for (const key of inMemory.keys()) {
    if (key.startsWith('network:') && !liveKeys.has(key)) inMemory.delete(key)
  }
  result.networkPreferences = nextPreferences
  return result
}

/** A rate or an amount of bytes: a positive whole number, or nothing. */
function byteCount(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined
}

/** Keeps only fields of the right type (what every reader downstream assumes, e.g.
 * NetworkEditPopover's `customName?.trim()`), entry by entry, rather than discarding every
 * network over one bad entry. An entry left with no field is dropped, so resetting a network
 * removes it from the file. */
function sanitizeNetworkPreferences(parsed: unknown): NetworkPreferences {
  if (!isRecord(parsed)) return {}

  const result: NetworkPreferences = {}
  for (const [id, value] of Object.entries(parsed)) {
    if (!isRecord(value)) continue
    const preference: NetworkPreference = {}
    if (typeof value.customName === 'string') preference.customName = value.customName
    if (typeof value.colorId === 'string') preference.colorId = value.colorId
    const proxy = sanitizeProxyConfig(value.proxy)
    if (proxy) preference.proxy = proxy
    if (value.off === true) preference.off = true
    preference.speedLimit = byteCount(value.speedLimit)
    preference.dataLimit = byteCount(value.dataLimit)
    if (
      value.dataLimitPeriod === 'day' ||
      value.dataLimitPeriod === 'week' ||
      value.dataLimitPeriod === 'month'
    ) {
      preference.dataLimitPeriod = value.dataLimitPeriod
    }
    for (const key of Object.keys(preference) as (keyof NetworkPreference)[]) {
      if (preference[key] === undefined) delete preference[key]
    }
    if (Object.keys(preference).length > 0) result[id] = preference
  }
  return result
}

/** Trusts nothing past "this is valid JSON" — the file may be hand-edited or from an older
 * version, and a patch comes from the renderer. Every field is checked on its own, so one bad
 * value only loses that value. An `undefined` field in a patch clears it. */
function sanitizeSettings(parsed: unknown): AppSettings {
  if (!isRecord(parsed)) return {}

  const { themeSource, destinationDir, downloadsAtOnce } = parsed
  const settings: AppSettings = {}
  if (parsed.downloadSchedule !== undefined) {
    settings.downloadSchedule = validSchedule(parsed.downloadSchedule)
      ? parsed.downloadSchedule
      : { ...DEFAULT_DOWNLOAD_SCHEDULE, enabled: true, days: [] }
  }
  // 'system' was once an option — dropping it falls back to the OS appearance (loadThemeSource).
  if (themeSource === 'light' || themeSource === 'dark') settings.themeSource = themeSource
  if (typeof parsed.v1ErrorReporting === 'boolean')
    settings.v1ErrorReporting = parsed.v1ErrorReporting
  if (parsed.autoUpdate === false) settings.autoUpdate = false
  if (typeof destinationDir === 'string' && isAbsolute(destinationDir)) {
    settings.destinationDir = destinationDir
  }
  if (
    typeof parsed.defaultDestinationDir === 'string' &&
    isAbsolute(parsed.defaultDestinationDir)
  ) {
    settings.defaultDestinationDir = parsed.defaultDestinationDir
  }
  // Clamped rather than dropped: a count saved under an older, higher limit keeps the most allowed.
  if (Number.isInteger(downloadsAtOnce) && (downloadsAtOnce as number) >= DOWNLOADS_AT_ONCE.min) {
    settings.downloadsAtOnce = Math.min(downloadsAtOnce as number, DOWNLOADS_AT_ONCE.max)
  }
  if (parsed.networkPreferences !== undefined) {
    settings.networkPreferences = sanitizeNetworkPreferences(parsed.networkPreferences)
  }
  if (typeof parsed.telegramProxyProfileId === 'string') {
    settings.telegramProxyProfileId = parsed.telegramProxyProfileId
  }
  if (typeof parsed.torrentProxyProfileId === 'string') {
    settings.torrentProxyProfileId = parsed.torrentProxyProfileId
  }
  const speedLimit = byteCount(parsed.speedLimit)
  if (speedLimit !== undefined) settings.speedLimit = speedLimit
  const slowModeSpeed = byteCount(parsed.slowModeSpeed)
  if (slowModeSpeed !== undefined) settings.slowModeSpeed = slowModeSpeed
  if (parsed.slowMode === true) settings.slowMode = true
  if (parsed.speedUnit === 'bytes' || parsed.speedUnit === 'bits') {
    settings.speedUnit = parsed.speedUnit
  }
  if (parsed.browserExtensionUsed === true) settings.browserExtensionUsed = true
  if (parsed.httpBackend === 'rust' || parsed.httpBackend === 'typescript') {
    settings.httpBackend = parsed.httpBackend
  }
  if (typeof parsed.httpFallback === 'boolean') settings.httpFallback = parsed.httpFallback
  return settings
}

/** The settings, proxy passwords unsealed: for the main process only (see
 * networkPreferencesForWindow). */
export async function loadSettings(): Promise<AppSettings> {
  // Reading can fall back to defaults; only a save must not act on a failed read.
  try {
    return unsealSettings(sanitizeSettings(await readJson(settingsPath())))
  } catch {
    return {}
  }
}

/** Seals the proxy passwords a file from an older version has in the clear. Writes nothing when
 * there are none, or no keychain to seal them with. */
export async function sealProxyPasswords(): Promise<void> {
  if (!canSealPasswords()) return
  const settings = sanitizeSettings(await readJson(settingsPath()))
  const inClear = Object.values(settings.networkPreferences ?? {}).some((preference) =>
    Boolean(preference.proxy?.password)
  )
  if (!inClear) return
  await updateJson(settingsPath(), (current) => passwordsSealed(sanitizeSettings(current)))
}

/** Merges `patch` over what's saved. */
export function saveSettings(patch: unknown): Promise<void> {
  if (
    isRecord(patch) &&
    patch.downloadSchedule !== undefined &&
    !validSchedule(patch.downloadSchedule)
  ) {
    return Promise.reject(new Error('Choose different start and stop times and at least one day.'))
  }
  return updateJson(settingsPath(), (current) => {
    const saved = sanitizeSettings(current)
    const safePatch = withSavedProxyPasswords(patch, saved)
    const merged = { ...saved, ...(isRecord(safePatch) ? safePatch : {}) }
    if (isRecord(patch) && 'defaultDestinationDir' in patch && !patch.defaultDestinationDir) {
      delete (merged as Record<string, unknown>).defaultDestinationDir
    }
    return passwordsSealed(sanitizeSettings(merged))
  })
}

/** Saves carryOverDevicePreferences for these networks, and says whether anything moved. */
export async function carryOverNetworkPreferences(
  networks: { id: string; device: string }[]
): Promise<boolean> {
  const saved = (await loadSettings()).networkPreferences ?? {}
  if (carryOverDevicePreferences(saved, networks) === saved) return false
  await updateJson(settingsPath(), (current) => {
    const settings = sanitizeSettings(current)
    return {
      ...settings,
      networkPreferences: carryOverDevicePreferences(settings.networkPreferences ?? {}, networks)
    }
  })
  return true
}

export async function loadThemeSource(): Promise<ThemeSource> {
  const { themeSource } = await loadSettings()
  // First run — follow whatever the OS appearance is right now rather than a fixed theme.
  return themeSource ?? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
}

/** Network names/colors lived in their own network-preferences.json up to 1.0.0-rc.8. Folds
 * that file into app-settings.json once, then deletes it (a corrupt one is just deleted). */
export async function migrateLegacyNetworkPreferences(): Promise<void> {
  const legacyPath = join(app.getPath('userData'), 'network-preferences.json')
  const legacy = await readJson(legacyPath)
  if (legacy !== undefined) {
    await updateJson(settingsPath(), (current) => {
      const settings = sanitizeSettings(current)
      return settings.networkPreferences
        ? settings
        : { ...settings, networkPreferences: sanitizeNetworkPreferences(legacy) }
    })
  }
  await rm(legacyPath, { force: true })
}
