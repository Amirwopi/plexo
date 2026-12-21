function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

/** Local wall-clock time with milliseconds, e.g. 14:03:22.481. */
export function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

export function formatCount(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '0'
}

/** JSON for an expanded structured-data row, bounded so one huge object can't stall the DOM. */
export function prettyJson(value: unknown, maxLength = 24_000): string {
  let text: string
  try {
    text = JSON.stringify(value, null, 2) ?? 'undefined'
  } catch {
    text = '[Unserializable data]'
  }
  return text.length > maxLength
    ? `${text.slice(0, maxLength)}\n… [${text.length - maxLength} more characters]`
    : text
}

/** One log entry as plain text, for Copy. */
export function entryToText(entry: {
  timestamp: number
  level: string
  scope: string
  message: string
  operationId?: string
  data?: unknown
}): string {
  let line = `${new Date(entry.timestamp).toISOString()} ${entry.level.toUpperCase().padEnd(5)} [${entry.scope}]`
  if (entry.operationId) line += ` [op:${entry.operationId}]`
  line += ` ${entry.message}`
  if (entry.data !== undefined) {
    try {
      const data = JSON.stringify(entry.data) ?? ''
      line += `\n    data: ${data.length > 16_000 ? `${data.slice(0, 16_000)}… [${data.length - 16_000} more characters]` : data}`
    } catch {
      line += '\n    data: [Unserializable data]'
    }
  }
  return line
}
