import type {
  ProxyConfig,
  ProxyProfileSummary,
  ProxyType,
  ResolvedProxyProfile,
  TelegramConnectionRoute
} from '../../shared/types'

const PROTOCOL_RANK: Record<ProxyType, number> = {
  socks5: 0,
  http: 1,
  https: 2,
  socks4: 3
}

const TELEGRAM_NAME_HINT = /(?:telegram|\btg\b)/i

/** Never includes credentials. */
export function formatTelegramProxyLabel(
  profile: Pick<ProxyProfileSummary, 'name' | 'type' | 'host' | 'port'>
): string {
  const endpoint = `${profile.type.toUpperCase()} ${profile.host}:${profile.port}`
  return profile.name ? `${profile.name} (${endpoint})` : endpoint
}

export function resolvedProfileToProxyConfig(profile: ResolvedProxyProfile): ProxyConfig {
  return {
    enabled: true,
    type: profile.type,
    host: profile.host,
    port: profile.port,
    ...(profile.username ? { username: profile.username } : {}),
    ...(profile.password !== undefined ? { password: profile.password } : {}),
    id: profile.id,
    ...(profile.name ? { name: profile.name } : {})
  }
}

/**
 * Orders enabled proxy profiles for Telegram fallback:
 * 1. Previously working / saved Telegram proxy profile (preferredId)
 * 2. Enabled profiles whose name hints at Telegram (e.g. "telegram", "tg")
 * 3. Remaining enabled profiles
 * Within each tier, prefers SOCKS5 > HTTP > HTTPS > SOCKS4, then oldest first.
 */
export function orderTelegramProxyCandidates(
  profiles: readonly ProxyProfileSummary[],
  preferredId?: string
): ProxyProfileSummary[] {
  const enabled = profiles.filter((profile) => profile.enabled)
  const tierOf = (profile: ProxyProfileSummary): number => {
    if (preferredId && profile.id === preferredId) return 0
    if (profile.name && TELEGRAM_NAME_HINT.test(profile.name)) return 1
    return 2
  }
  return [...enabled].sort((a, b) => {
    const tierDiff = tierOf(a) - tierOf(b)
    if (tierDiff !== 0) return tierDiff
    const protoDiff = PROTOCOL_RANK[a.type] - PROTOCOL_RANK[b.type]
    if (protoDiff !== 0) return protoDiff
    return a.createdAt - b.createdAt
  })
}

export interface TelegramFallbackResult<T> {
  client: T
  route: TelegramConnectionRoute
  lockedProxyId?: string
}

export interface TelegramFallbackOptions<T> {
  /** Proxy profile already verified and locked in this session; reused directly until it fails. */
  activeProxyId?: string
  /** Previously persisted working proxy profile id to try first when falling back. */
  preferredProxyId?: string
  listProfiles: () => Promise<ProxyProfileSummary[]>
  resolveProfile: (id: string) => Promise<ResolvedProxyProfile>
  tryDirect: () => Promise<T>
  tryProxy: (profile: ResolvedProxyProfile) => Promise<T>
  signal?: AbortSignal
  onLog?: (level: 'info' | 'warn', message: string) => void
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
}

function safeErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/password[^\n]*/gi, 'password [redacted]')
}

/**
 * Connects to Telegram:
 * - If a working proxy was already locked in for this session, stays on that proxy.
 * - Otherwise tests direct connectivity first; if direct fails, tests enabled proxy profiles
 *   in priority order and locks onto the first one that connects cleanly.
 */
export async function connectTelegramWithFallback<T>(
  options: TelegramFallbackOptions<T>
): Promise<TelegramFallbackResult<T>> {
  const log = options.onLog ?? (() => {})
  throwIfAborted(options.signal)

  // 1. Once a proxy succeeded in this session, keep using it without re-probing direct every time.
  if (options.activeProxyId) {
    try {
      const locked = await options.resolveProfile(options.activeProxyId)
      throwIfAborted(options.signal)
      const label = formatTelegramProxyLabel(locked)
      const client = await options.tryProxy(locked)
      return {
        client,
        route: { mode: 'proxy', profileId: locked.id, label },
        lockedProxyId: locked.id
      }
    } catch (error) {
      throwIfAborted(options.signal)
      log(
        'warn',
        `Locked Telegram proxy failed (${safeErrorText(error)}); re-checking direct and enabled proxy profiles.`
      )
    }
  }

  // 2. Check direct connection to Telegram first.
  throwIfAborted(options.signal)
  log('info', 'Checking direct connection to Telegram…')
  let directError: unknown
  try {
    const client = await options.tryDirect()
    log('info', 'Connected to Telegram directly.')
    return { client, route: { mode: 'direct' } }
  } catch (error) {
    throwIfAborted(options.signal)
    directError = error
    log(
      'warn',
      `Direct connection to Telegram failed (${safeErrorText(error)}); checking enabled proxy profiles.`
    )
  }

  // 3. Direct failed: try enabled proxy profiles in priority order.
  throwIfAborted(options.signal)
  let profiles: ProxyProfileSummary[] = []
  try {
    profiles = await options.listProfiles()
  } catch (error) {
    throwIfAborted(options.signal)
    log('warn', `Could not read proxy profiles (${safeErrorText(error)}).`)
    throw directError
  }

  const candidates = orderTelegramProxyCandidates(profiles, options.preferredProxyId)
  if (candidates.length === 0) {
    throw new Error(
      `Could not reach Telegram directly (${safeErrorText(directError)}) and no enabled proxy profiles are configured.`
    )
  }

  const failures: string[] = []
  for (const summary of candidates) {
    throwIfAborted(options.signal)
    const label = formatTelegramProxyLabel(summary)
    let resolved: ResolvedProxyProfile
    try {
      resolved = await options.resolveProfile(summary.id)
    } catch (error) {
      throwIfAborted(options.signal)
      const reason = safeErrorText(error)
      log('warn', `Skipping proxy profile ${label}: ${reason}`)
      failures.push(`${label}: ${reason}`)
      continue
    }

    throwIfAborted(options.signal)
    log('info', `Testing Telegram connection via proxy ${label}…`)
    try {
      const client = await options.tryProxy(resolved)
      log('info', `Connected to Telegram via proxy ${label}.`)
      return {
        client,
        route: { mode: 'proxy', profileId: resolved.id, label },
        lockedProxyId: resolved.id
      }
    } catch (error) {
      throwIfAborted(options.signal)
      const reason = safeErrorText(error)
      log('warn', `Telegram connection via proxy ${label} failed: ${reason}`)
      failures.push(`${label}: ${reason}`)
    }
  }

  throw new Error(
    `Could not connect to Telegram directly (${safeErrorText(directError)}) or through ${candidates.length} enabled proxy ${candidates.length === 1 ? 'profile' : 'profiles'} (${failures.join('; ')}).`
  )
}
