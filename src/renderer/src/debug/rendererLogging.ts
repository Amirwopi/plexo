import type { DebugLogLevel, DebugRendererLogInput } from '@shared/debug'

const LEVELS: readonly DebugLogLevel[] = ['debug', 'log', 'info', 'warn', 'error']
const MAX_STRING_LENGTH = 4000
const MAX_ARRAY_ITEMS = 20
const MAX_OBJECT_KEYS = 30
const MAX_DEPTH = 4

interface DebugLoggingWindow extends Window {
  __plexoDebugLogging?: boolean
}

function truncate(text: string, maxLength = MAX_STRING_LENGTH): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`
}

/** Best-effort conversion of a renderer console argument into something structured-cloneable
 * and bounded. Main runs the real redaction; this only keeps IPC payloads safe and small. */
function toCloneable(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
      return truncate(value)
    case 'number':
      return Number.isFinite(value) ? value : String(value)
    case 'boolean':
      return value
    case 'bigint':
      return `${value.toString()}n`
    case 'undefined':
      return undefined
    case 'symbol':
      return String(value)
    case 'function':
      return `[Function ${value.name || 'anonymous'}]`
  }
  const object = value as object
  if (object instanceof Error) {
    return {
      name: object.name,
      message: truncate(object.message),
      ...(object.stack ? { stack: truncate(object.stack) } : {})
    }
  }
  if (object instanceof Date) {
    return Number.isNaN(object.getTime()) ? 'Invalid Date' : object.toISOString()
  }
  if (seen.has(object)) return '[Circular]'
  if (depth >= MAX_DEPTH) return '[Max depth]'
  seen.add(object)
  try {
    if (Array.isArray(object)) {
      return object
        .slice(0, MAX_ARRAY_ITEMS)
        .map((item) => toCloneable(item, depth + 1, seen) ?? null)
    }
    const out: Record<string, unknown> = {}
    let kept = 0
    for (const key of Object.keys(object as Record<string, unknown>)) {
      if (kept >= MAX_OBJECT_KEYS) {
        out['…'] = '[more keys]'
        break
      }
      const converted = toCloneable((object as Record<string, unknown>)[key], depth + 1, seen)
      if (converted !== undefined) {
        out[key] = converted
        kept++
      }
    }
    return out
  } catch {
    return '[Unserializable]'
  } finally {
    seen.delete(object)
  }
}

function formatArgument(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(toCloneable(value, 0, new WeakSet<object>())) ?? String(value)
    } catch {
      // Fall through to String().
    }
  }
  try {
    return String(value)
  } catch {
    return '[Unprintable]'
  }
}

/**
 * Mirrors renderer console.* calls, uncaught errors and unhandled rejections into the
 * main-process debug ring. Original console behavior is untouched, and failures to forward are
 * swallowed so logging can never break the page or recurse.
 */
export function installRendererDebugLogging(): void {
  if (typeof window === 'undefined') return
  const api = window.plexo
  if (!api || typeof api.logDebugRenderer !== 'function') return
  const marker = window as DebugLoggingWindow
  if (marker.__plexoDebugLogging) return
  marker.__plexoDebugLogging = true

  const forward = (level: DebugLogLevel, scope: string, message: string, data?: unknown): void => {
    try {
      const entry: DebugRendererLogInput = {
        level,
        scope,
        message: truncate(message),
        ...(data !== undefined ? { data } : {})
      }
      void api.logDebugRenderer(entry).catch(() => {})
    } catch {
      // Never let debug forwarding break the renderer.
    }
  }

  const consoleTarget = console as unknown as Record<DebugLogLevel, (...data: unknown[]) => void>
  for (const level of LEVELS) {
    const original = consoleTarget[level].bind(console)
    consoleTarget[level] = (...args: unknown[]): void => {
      original(...args)
      const structured = args.filter(
        (arg): arg is object => typeof arg === 'object' && arg !== null
      )
      const data =
        structured.length === 1
          ? toCloneable(structured[0], 0, new WeakSet<object>())
          : structured.length > 1
            ? structured.map((arg) => toCloneable(arg, 0, new WeakSet<object>()))
            : undefined
      forward(level, 'console', args.map(formatArgument).join(' '), data)
    }
  }

  window.addEventListener('error', (event) => {
    const error = event.error instanceof Error ? event.error : undefined
    forward(
      'error',
      'window',
      `Uncaught ${event.message || 'error'}`,
      toCloneable(
        {
          message: event.message,
          filename: event.filename,
          lineno: event.lineno,
          colno: event.colno,
          ...(error ? { error } : {})
        },
        0,
        new WeakSet<object>()
      )
    )
  })

  window.addEventListener('unhandledrejection', (event) => {
    forward(
      'error',
      'rejection',
      `Unhandled rejection: ${formatArgument(event.reason)}`,
      toCloneable(event.reason, 0, new WeakSet<object>())
    )
  })
}
