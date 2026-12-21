import { format } from 'node:util'
import type {
  DebugJsonValue,
  DebugLogEntry,
  DebugLogInput,
  DebugLogLevel,
  DebugLogStats
} from '../../shared/debug'

/** Kept in this module's source rather than imported so node's type-stripping can run it directly. */
export const DEBUG_LOG_LIMIT = 2000
export const REDACTED = '[REDACTED]'

const MAX_MESSAGE_LENGTH = 8000
const MAX_SCOPE_LENGTH = 48
const MAX_OPERATION_ID_LENGTH = 128
const MAX_STRING_LENGTH = 4000
const MAX_STACK_LENGTH = 8000
const MAX_DATA_DEPTH = 6
const MAX_DATA_ITEMS = 50
const MAX_DATA_KEYS = 60

const LEVELS: readonly DebugLogLevel[] = ['debug', 'log', 'info', 'warn', 'error']

export function normalizeDebugLevel(level: unknown): DebugLogLevel {
  return typeof level === 'string' && (LEVELS as readonly string[]).includes(level)
    ? (level as DebugLogLevel)
    : 'info'
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`
}

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

const SENSITIVE_EXACT = new Set([
  'auth',
  'pwd',
  'pass',
  'passwd',
  'sig',
  'signature',
  'bearer',
  'jwt',
  'session',
  'oauth',
  'apikey',
  'apihash'
])

const SENSITIVE_SUBSTRINGS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'authorization',
  'cookie',
  'credential',
  'apikey',
  'apihash',
  'privatekey',
  'accesskey',
  'signingkey',
  'sessionkey',
  'sessionid',
  'sessionstring'
]

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase())
}

/** Whether a data key names a credential. `hasPassword` style booleans are preserved separately. */
export function isSensitiveKey(key: string): boolean {
  if (!key) return false
  const compact = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!compact) return false
  if (SENSITIVE_EXACT.has(compact)) return true
  if (SENSITIVE_SUBSTRINGS.some((part) => compact.includes(part))) return true
  return (
    compact.endsWith('auth') ||
    compact.endsWith('secret') ||
    compact.endsWith('cookie') ||
    compact.endsWith('signature') ||
    compact.endsWith('passwd') ||
    compact.endsWith('password')
  )
}

/** `hasPassword: true` / `isAuthorized: false` describe state; they are not the secret itself. */
function isBooleanStateKey(key: string, value: unknown): boolean {
  if (typeof value !== 'boolean') return false
  const words = keyWords(key)
  return words.length > 1 && (words[0] === 'has' || words[0] === 'is')
}

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi
const PROTOCOL_RELATIVE_USERINFO = /(^|[\s"'(=,])(\/\/)([^/\s@]+)@/gm

const SENSITIVE_QUERY_KEYS = [
  'access_token',
  'refresh_token',
  'id_token',
  'auth_token',
  'auth_code',
  'token',
  'auth',
  'authorization',
  'code',
  'api_key',
  'api-key',
  'apikey',
  'key',
  'secret',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'sig',
  'signature',
  'session',
  'sessionid',
  'session_id',
  'credential',
  'credentials',
  'policy',
  'key-pair-id',
  'x-amz-[a-z0-9-]+'
].join('|')
const URL_SECRET_QUERY = new RegExp(`([?&](?:${SENSITIVE_QUERY_KEYS})=)([^&#\\s"'<>]*)`, 'gi')

const HEADER_LINE =
  /\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-auth-token)\b["']?\s*:\s*[^\r\n,}]+/gi
const AUTH_SCHEME = /\b(Bearer|Basic|Digest|Negotiate)\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{4,}/gi
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g

const SECRET_KEY_ALTERNATION = [
  'password\\w*',
  'passwd\\w*',
  'pwd',
  'passphrase',
  'secret\\w*',
  'access[_-]?token',
  'refresh[_-]?token',
  'id[_-]?token',
  'auth[_-]?token',
  'api[_-]?key',
  'api[_-]?hash',
  'x-api-key',
  'x-auth-token',
  'authorization',
  'proxy-authorization',
  'set-cookie',
  'cookies?',
  'session(?:[_-]?(?:id|key|string))?',
  'credentials?',
  'client[_-]?secret',
  'private[_-]?key',
  'sealedpassword',
  'encryptedpassword',
  'token'
].join('|')
const TEXT_KEY_VALUE = new RegExp(
  `(\\b(?:${SECRET_KEY_ALTERNATION})\\b["']?\\s*[:=]\\s*)(\\[REDACTED\\]|"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;&}\\]]+)`,
  'gi'
)

/**
 * Removes credentials from free text: URL userinfo, token-bearing query parameters, Authorization/
 * Cookie header values, bearer/basic schemes, JWTs and `key=value` style secrets. Idempotent, so
 * sanitizing an already sanitized string changes nothing.
 */
export function redactDebugText(text: string): string {
  if (!text) return text
  return text
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(PROTOCOL_RELATIVE_USERINFO, `$1$2${REDACTED}@`)
    .replace(URL_SECRET_QUERY, `$1${REDACTED}`)
    .replace(HEADER_LINE, `$1: ${REDACTED}`)
    .replace(AUTH_SCHEME, `$1 ${REDACTED}`)
    .replace(JWT_TOKEN, REDACTED)
    .replace(TEXT_KEY_VALUE, (_match, prefix: string, value: string) => {
      const quote = value[0] === '"' || value[0] === "'" ? value[0] : ''
      return `${prefix}${quote}${REDACTED}${quote}`
    })
}

export function sanitizeDebugString(value: string, maxLength = MAX_STRING_LENGTH): string {
  return truncate(redactDebugText(value), maxLength)
}

function sanitizeValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>
): DebugJsonValue | undefined {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
      return sanitizeDebugString(value)
    case 'boolean':
      return value
    case 'number':
      return Number.isFinite(value) ? value : String(value)
    case 'bigint':
      return value.toString()
    case 'undefined':
      return undefined
    case 'symbol':
      return redactDebugText(String(value))
    case 'function':
      return `[Function ${value.name || 'anonymous'}]`
  }

  const object = value as object
  if (object instanceof Error) {
    if (seen.has(object)) return '[Circular]'
    seen.add(object)
    try {
      const error = object as Error & { code?: unknown; cause?: unknown }
      const out: { [key: string]: DebugJsonValue } = {
        name: sanitizeDebugString(error.name, 120),
        message: sanitizeDebugString(error.message)
      }
      if (error.stack) out.stack = truncate(redactDebugText(error.stack), MAX_STACK_LENGTH)
      if (typeof error.code === 'string' || typeof error.code === 'number') out.code = error.code
      if (error.cause !== undefined && depth < MAX_DATA_DEPTH) {
        const cause = sanitizeValue(error.cause, depth + 1, seen)
        if (cause !== undefined) out.cause = cause
      }
      return out
    } finally {
      seen.delete(object)
    }
  }
  if (object instanceof Date) {
    try {
      return object.toISOString()
    } catch {
      return '[Invalid Date]'
    }
  }
  if (object instanceof URL) return sanitizeDebugString(object.href)
  if (object instanceof RegExp) return sanitizeDebugString(String(object))
  if (object instanceof ArrayBuffer) return `[ArrayBuffer ${object.byteLength} bytes]`
  if (ArrayBuffer.isView(object)) {
    const name = object.constructor?.name ?? 'Binary'
    return `[${name} ${object.byteLength} bytes]`
  }
  if (seen.has(object)) return '[Circular]'
  if (depth >= MAX_DATA_DEPTH) return '[Max depth]'
  seen.add(object)
  try {
    if (Array.isArray(object)) {
      const items = object
        .slice(0, MAX_DATA_ITEMS)
        .map((item) => sanitizeValue(item, depth + 1, seen) ?? null)
      if (object.length > MAX_DATA_ITEMS)
        items.push(`[${object.length - MAX_DATA_ITEMS} more items]`)
      return items
    }
    if (object instanceof Set) {
      const values = [...object]
      const items = values
        .slice(0, MAX_DATA_ITEMS)
        .map((item) => sanitizeValue(item, depth + 1, seen) ?? null)
      if (values.length > MAX_DATA_ITEMS)
        items.push(`[${values.length - MAX_DATA_ITEMS} more items]`)
      return items
    }
    if (object instanceof Map) {
      const entries = [...object.entries()]
      const items = entries
        .slice(0, MAX_DATA_ITEMS)
        .map(([entryKey, entryValue]) => [
          sanitizeValue(entryKey, depth + 1, seen) ?? null,
          sanitizeValue(entryValue, depth + 1, seen) ?? null
        ])
      if (entries.length > MAX_DATA_ITEMS)
        items.push([`[${entries.length - MAX_DATA_ITEMS} more items]`, null])
      return items
    }

    const record = object as Record<string, unknown>
    // Native/request header shapes: [{ name: 'Authorization', value: '...' }].
    const headerName =
      typeof record.name === 'string'
        ? record.name
        : typeof record.key === 'string'
          ? record.key
          : null
    const redactHeaderValue = headerName !== null && isSensitiveKey(headerName) && 'value' in record
    const keys = Object.keys(record)
    const out: { [key: string]: DebugJsonValue } = {}
    let kept = 0
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      if (kept >= MAX_DATA_KEYS) {
        out['…'] = `[${keys.length - kept} more keys]`
        break
      }
      let raw: unknown
      try {
        raw = record[key]
      } catch {
        kept++
        out[key] = '[Unreadable]'
        continue
      }
      if (raw === undefined) continue
      kept++
      if (
        (redactHeaderValue && (key === 'value' || key === 'values')) ||
        (isSensitiveKey(key) && !isBooleanStateKey(key, raw))
      ) {
        out[key] = REDACTED
        continue
      }
      const sanitized = sanitizeValue(raw, depth + 1, seen)
      if (sanitized !== undefined) out[key] = sanitized
    }
    return out
  } finally {
    seen.delete(object)
  }
}

/** Recursively converts any value into bounded, JSON-safe, secret-redacted debug data. */
export function sanitizeDebugValue(value: unknown): DebugJsonValue | undefined {
  return sanitizeValue(value, 0, new WeakSet<object>())
}

// ---------------------------------------------------------------------------
// Console argument parsing
// ---------------------------------------------------------------------------

function consoleScope(args: unknown[]): string {
  const first = args[0]
  if (typeof first !== 'string') return 'console'
  const match = /^\[([^\]\r\n]{1,48})\]\s*/.exec(first)
  if (!match) return 'console'
  const parts = match[1]
    .trim()
    .split(/\s+/)
    .map((part) => part.toLowerCase().replace(/[^a-z0-9:_-]/g, ''))
    .filter(Boolean)
  if (parts.length === 0) return 'console'
  if (parts[0] === 'plexo') return parts[1] ?? 'main'
  return parts[0]
}

function fallbackString(value: unknown): string {
  try {
    if (typeof value === 'string') return value
    if (value instanceof Error) return `${value.name}: ${value.message}`
    return String(value)
  } catch {
    return '[Unprintable]'
  }
}

/** Turns console.* arguments into a structured log input: scope from `[plexo scope]`, formatted
 * message, and the object/Error arguments as sanitized structured data. */
export function parseConsoleArgs(level: DebugLogLevel, args: unknown[]): DebugLogInput {
  let message: string
  try {
    message = args.length === 0 ? '' : format(...args)
  } catch {
    message = args.map(fallbackString).join(' ')
  }
  const structured = args.filter((arg): arg is object => typeof arg === 'object' && arg !== null)
  let data: unknown
  if (structured.length === 1) data = structured[0]
  else if (structured.length > 1) data = structured
  // Node/Electron write process warnings to stderr, which the main process surfaces through
  // console.error as "(node:123) Warning: …". Classify those as warnings, not errors.
  const effectiveLevel: DebugLogLevel =
    level === 'error' && /^\(node:\d+\)\s+(?:\[[^]]+\]\s+)?\w*Warning:/.test(message)
      ? 'warn'
      : level
  return {
    level: effectiveLevel,
    scope: consoleScope(args),
    message,
    ...(data !== undefined ? { data } : {})
  }
}

// ---------------------------------------------------------------------------
// Ring buffer
// ---------------------------------------------------------------------------

/**
 * Bounded, newest-last store of structured debug entries. Every entry is redacted and sanitized
 * here, at the single choke point, so neither storage nor any snapshot/IPC export can leak one.
 */
export class DebugLogBuffer {
  private entries: DebugLogEntry[] = []
  private nextId = 1
  private totalLogged = 0
  private droppedCount = 0
  private generation = 0
  private readonly limit: number

  constructor(limit: number = DEBUG_LOG_LIMIT) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError('Debug log buffer limit must be a positive integer')
    }
    this.limit = limit
  }

  add(input: DebugLogInput): DebugLogEntry {
    const level = normalizeDebugLevel(input.level)
    const rawScope = typeof input.scope === 'string' ? input.scope.trim() : ''
    const scope = truncate(redactDebugText(rawScope || 'main'), MAX_SCOPE_LENGTH)
    const rawMessage = typeof input.message === 'string' ? input.message : String(input.message)
    const message = truncate(redactDebugText(rawMessage), MAX_MESSAGE_LENGTH)
    let data: DebugJsonValue | undefined
    if (input.data !== undefined) {
      try {
        data = sanitizeDebugValue(input.data)
      } catch {
        // Exotic objects (throwing proxies/getters) must never make logging throw.
        data = '[Unserializable data]'
      }
    }
    const rawOperationId = typeof input.operationId === 'string' ? input.operationId.trim() : ''
    const operationId = rawOperationId
      ? truncate(redactDebugText(rawOperationId), MAX_OPERATION_ID_LENGTH)
      : undefined
    const timestamp =
      typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
        ? input.timestamp
        : Date.now()

    const entry: DebugLogEntry = {
      id: this.nextId++,
      timestamp,
      level,
      scope,
      message,
      ...(data !== undefined ? { data } : {}),
      ...(operationId !== undefined ? { operationId } : {})
    }
    this.entries.push(entry)
    this.totalLogged++
    if (this.entries.length > this.limit) {
      const overflow = this.entries.length - this.limit
      this.entries.splice(0, overflow)
      this.droppedCount += overflow
    }
    return entry
  }

  stats(): DebugLogStats {
    return {
      limit: this.limit,
      size: this.entries.length,
      totalLogged: this.totalLogged,
      droppedCount: this.droppedCount,
      nextId: this.nextId,
      generation: this.generation
    }
  }

  /** Oldest first. The entries are plain JSON values, so a shallow copy is a safe snapshot. */
  snapshot(): DebugLogEntry[] {
    return this.entries.slice()
  }

  /** Entries newer than `id`, oldest first. Used to flush only what the debug window hasn't seen. */
  after(id: number): DebugLogEntry[] {
    const first = this.entries[0]
    const last = this.entries[this.entries.length - 1]
    if (!first || !last || id >= last.id) return []
    if (id < first.id) return this.entries.slice()
    return this.entries.filter((entry) => entry.id > id)
  }

  get lastId(): number {
    return this.nextId - 1
  }

  /** Empties the ring. Ids and lifetime counters keep increasing, so stale live entries can be
   * recognized by id after a clear. */
  clear(): DebugLogStats {
    this.entries = []
    this.generation++
    return this.stats()
  }
}
