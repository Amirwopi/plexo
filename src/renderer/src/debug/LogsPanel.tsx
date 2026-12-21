import type { DebugLogEntry, DebugLogLevel, DebugLogStats } from '@shared/debug'
import {
  ArrowDownToLine,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Pause,
  Play,
  Search,
  Terminal,
  Trash2,
  X
} from 'lucide-react'
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { describeError } from '../utils/format'
import { entryToText, formatClock, formatCount, prettyJson } from './format'

export interface DebugToast {
  kind: 'success' | 'error' | 'info'
  message: string
}

export interface LogsPanelProps {
  logs: DebugLogEntry[]
  logStats: DebugLogStats | null
  paused: boolean
  pendingCount: number
  connected: boolean
  onSetPaused: (next: boolean) => void
  onClear: () => Promise<void>
  onNotify: (toast: DebugToast) => void
}

type LevelFilter = 'all' | DebugLogLevel

const LEVELS: readonly DebugLogLevel[] = ['error', 'warn', 'info', 'log', 'debug']
const LEVEL_LABELS: Record<DebugLogLevel, string> = {
  error: 'Error',
  warn: 'Warn',
  info: 'Info',
  log: 'Log',
  debug: 'Debug'
}
const LEVEL_DOTS: Record<DebugLogLevel, string> = {
  error: '#ff9b9b',
  warn: '#f0c27a',
  info: '#8fcdea',
  log: '#83d1b4',
  debug: '#a3aab4'
}
/** Rows rendered at once; older filtered entries are one click away (keeps the DOM bounded). */
const RENDER_STEP = 300
const MAX_COPY_CHARS = 4_500_000

const LOG_GRID = 'grid-cols-[88px_58px_132px_minmax(0,1fr)_20px]'

function EmptyState({
  icon,
  title,
  detail,
  action
}: {
  icon: React.ReactNode
  title: string
  detail: string
  action?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="flex h-full min-h-[180px] flex-col items-center justify-center gap-2 px-6 py-8 text-center">
      <div className="flex size-9 items-center justify-center rounded-lg border border-border bg-[#14171b] text-muted-foreground">
        {icon}
      </div>
      <p className="text-[12.5px] font-semibold">{title}</p>
      <p className="max-w-md text-[11.5px] leading-relaxed text-muted-foreground">{detail}</p>
      {action}
    </div>
  )
}

function LogRow({
  entry,
  expanded,
  onToggle
}: {
  entry: DebugLogEntry
  expanded: boolean
  onToggle: () => void
}): React.JSX.Element {
  const hasData = entry.data !== undefined
  const rowRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    // Keep the expanded JSON in view when a row near the bottom of a short logs pane opens.
    if (expanded) rowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [expanded])
  return (
    <div
      ref={rowRef}
      className={`border-b border-[var(--border-subtle)] ${expanded ? 'bg-[rgba(255,255,255,0.025)]' : ''}`}
    >
      <button
        type="button"
        tabIndex={hasData ? 0 : -1}
        aria-expanded={hasData ? expanded : undefined}
        onClick={() => {
          if (hasData) onToggle()
        }}
        className={`dbg-log-row ${LOG_GRID} grid w-full items-start gap-2 px-2.5 py-1.5 text-left font-mono text-[11.5px] leading-[1.5] ${
          hasData ? 'dbg-log-row--expandable' : ''
        }`}
      >
        <span
          className="text-[11px] whitespace-nowrap text-muted-foreground tabular-nums"
          title={new Date(entry.timestamp).toISOString()}
        >
          {formatClock(entry.timestamp)}
        </span>
        <span
          className={`dbg-level dbg-level--${entry.level} inline-flex justify-center px-1 py-px text-[10px] font-semibold tracking-[0.08em] uppercase`}
        >
          {entry.level}
        </span>
        <span className="truncate font-semibold text-[#9fb4d8]" title={entry.scope}>
          {entry.scope}
        </span>
        <span className="min-w-0 break-words whitespace-pre-wrap text-foreground">
          {entry.message || <span className="text-muted-foreground italic">(empty message)</span>}
          {entry.operationId && (
            <span className="ml-2 inline-block rounded border border-border bg-[#14171b] px-1 py-px align-middle text-[9.5px] font-normal text-muted-foreground">
              op {entry.operationId}
            </span>
          )}
        </span>
        <span className="flex justify-end pt-0.5 text-muted-foreground">
          {hasData ? (
            expanded ? (
              <ChevronDown className="size-3.5" />
            ) : (
              <ChevronRight className="size-3.5" />
            )
          ) : null}
        </span>
      </button>
      {hasData && expanded && (
        <div className={`${LOG_GRID} grid gap-2 px-2.5 pb-2.5`}>
          <pre className="dbg-detail-pre col-start-4 max-h-64 overflow-auto">
            {prettyJson(entry.data)}
          </pre>
        </div>
      )}
    </div>
  )
}

export function LogsPanel({
  logs,
  logStats,
  paused,
  pendingCount,
  connected,
  onSetPaused,
  onClear,
  onNotify
}: LogsPanelProps): React.JSX.Element {
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all')
  const [scopeFilter, setScopeFilter] = useState('all')
  const [autoScroll, setAutoScroll] = useState(true)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<number>>(() => new Set<number>())
  // The cap resets whenever the filter key changes, without an effect: state written for an older
  // filter simply doesn't apply to the new key.
  const [renderState, setRenderState] = useState<{ key: string; limit: number }>({
    key: '',
    limit: RENDER_STEP
  })
  const [busyAction, setBusyAction] = useState<'clear' | 'export' | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const normalizedSearch = deferredSearch.trim().toLowerCase()

  const scopes = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of logs) counts.set(entry.scope, (counts.get(entry.scope) ?? 0) + 1)
    return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [logs])

  const levelCounts = useMemo(() => {
    const counts: Record<DebugLogLevel, number> = { error: 0, warn: 0, info: 0, log: 0, debug: 0 }
    for (const entry of logs) counts[entry.level]++
    return counts
  }, [logs])

  // A scope can vanish when logs are cleared or age out of the ring: behave as "all scopes" then,
  // without needing an effect to rewrite the stored choice.
  const activeScopeFilter =
    scopeFilter !== 'all' && scopes.some(([scope]) => scope === scopeFilter) ? scopeFilter : 'all'
  const filterKey = `${levelFilter}\u0000${activeScopeFilter}\u0000${normalizedSearch}`
  const renderLimit = renderState.key === filterKey ? renderState.limit : RENDER_STEP

  const filtered = useMemo(() => {
    const narrowed = logs.filter(
      (entry) =>
        (levelFilter === 'all' || entry.level === levelFilter) &&
        (activeScopeFilter === 'all' || entry.scope === activeScopeFilter)
    )
    if (!normalizedSearch) return narrowed
    return narrowed.filter((entry) => {
      if (entry.message.toLowerCase().includes(normalizedSearch)) return true
      if (entry.scope.toLowerCase().includes(normalizedSearch)) return true
      if (entry.operationId?.toLowerCase().includes(normalizedSearch)) return true
      if (entry.data !== undefined) {
        try {
          if ((JSON.stringify(entry.data) ?? '').toLowerCase().includes(normalizedSearch))
            return true
        } catch {
          // Unserializable data simply doesn't match the search.
        }
      }
      return false
    })
  }, [logs, levelFilter, activeScopeFilter, normalizedSearch])

  const hasActiveFilters =
    levelFilter !== 'all' || activeScopeFilter !== 'all' || search.trim().length > 0
  const visibleStart = Math.max(0, filtered.length - renderLimit)
  const visible = filtered.slice(visibleStart)
  const lastVisibleId = filtered.length > 0 ? filtered[filtered.length - 1].id : 0

  // Follow the tail while live, unfiltered by a manual scroll away from the bottom.
  useEffect(() => {
    if (!autoScroll || paused) return
    const element = listRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [
    autoScroll,
    paused,
    lastVisibleId,
    levelFilter,
    activeScopeFilter,
    normalizedSearch,
    renderLimit
  ])

  const handleScroll = (): void => {
    if (!autoScroll) return
    const element = listRef.current
    if (!element) return
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight
    if (distanceFromBottom > 48) setAutoScroll(false)
  }

  const resetFilters = (): void => {
    setLevelFilter('all')
    setScopeFilter('all')
    setSearch('')
  }

  const toggleExpanded = (id: number): void => {
    setExpandedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const handleCopy = async (): Promise<void> => {
    if (filtered.length === 0) {
      onNotify({ kind: 'info', message: 'Nothing to copy with the current filters.' })
      return
    }
    try {
      const text = filtered.map(entryToText).join('\n')
      await window.plexo.copyDebugText(text.slice(0, MAX_COPY_CHARS))
      onNotify({
        kind: 'success',
        message: `Copied ${formatCount(filtered.length)} log ${filtered.length === 1 ? 'entry' : 'entries'}${hasActiveFilters ? ' (filtered)' : ''}.`
      })
    } catch (cause) {
      onNotify({ kind: 'error', message: `Copy failed: ${describeError(cause)}` })
    }
  }

  const handleExport = async (): Promise<void> => {
    setBusyAction('export')
    try {
      const result = await window.plexo.exportDebugLogs()
      if (result.saved) {
        onNotify({
          kind: 'success',
          message: `Exported debug snapshot to ${result.filePath ?? 'the chosen file'}.`
        })
      } else {
        onNotify({ kind: 'info', message: 'Export canceled.' })
      }
    } catch (cause) {
      onNotify({ kind: 'error', message: `Export failed: ${describeError(cause)}` })
    } finally {
      setBusyAction(null)
    }
  }

  const handleClear = async (): Promise<void> => {
    setBusyAction('clear')
    try {
      await onClear()
      setExpandedIds(new Set<number>())
      onNotify({ kind: 'success', message: 'Cleared debug logs.' })
    } catch (cause) {
      onNotify({ kind: 'error', message: `Clear failed: ${describeError(cause)}` })
    } finally {
      setBusyAction(null)
    }
  }

  const countLabel = `${formatCount(logs.length)} buffered`
  const dropped = logStats?.droppedCount ?? 0

  return (
    <section
      aria-label="Logs"
      className="flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]"
    >
      <header className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Terminal className="size-3.5 shrink-0 text-[var(--text-secondary)]" />
            <h2 className="text-[10.5px] font-semibold tracking-[0.14em] text-[var(--text-secondary)] uppercase">
              Logs
            </h2>
            <span
              className="rounded-md border border-border bg-[#14171b] px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums"
              title="Filtered entries shown / entries in the buffer"
            >
              {formatCount(filtered.length)} / {formatCount(logs.length)}
            </span>
            {paused && (
              <span className="dbg-pill dbg-pill--warn">
                Paused{pendingCount > 0 ? ` · +${formatCount(pendingCount)} buffered` : ''}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="dbg-btn"
              aria-pressed={paused}
              onClick={() => onSetPaused(!paused)}
              title={
                paused
                  ? 'Resume live log updates and merge buffered entries'
                  : 'Pause live log updates (incoming entries are buffered)'
              }
            >
              {paused ? <Play className="size-3" /> : <Pause className="size-3" />}
              {paused ? 'Resume live' : 'Pause live'}
            </button>
            <button
              type="button"
              className="dbg-btn"
              aria-pressed={autoScroll}
              onClick={() => setAutoScroll((value) => !value)}
              title="Follow new log entries (turns off when you scroll up)"
            >
              <ArrowDownToLine className="size-3" />
              Auto-scroll
            </button>
            <button
              type="button"
              className="dbg-btn"
              onClick={() => void handleCopy()}
              disabled={filtered.length === 0}
              title="Copy the filtered log entries as text"
            >
              <Copy className="size-3" />
              Copy
            </button>
            <button
              type="button"
              className="dbg-btn"
              onClick={() => void handleExport()}
              disabled={busyAction !== null}
              title="Export the full debug snapshot (logs + diagnostics) as JSON"
            >
              <Download className="size-3" />
              {busyAction === 'export' ? 'Exporting…' : 'Export JSON'}
            </button>
            <button
              type="button"
              className="dbg-btn dbg-btn--danger"
              onClick={() => void handleClear()}
              disabled={busyAction !== null || logs.length === 0}
              title="Clear the main-process log ring buffer"
            >
              <Trash2 className="size-3" />
              {busyAction === 'clear' ? 'Clearing…' : 'Clear'}
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[210px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              className="dbg-input h-7 w-full pr-7 pl-7"
              placeholder="Search messages, scopes, data…"
              aria-label="Search logs"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearch('')}
                className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
          <select
            aria-label="Filter by scope"
            className="dbg-input h-7 max-w-[190px]"
            value={activeScopeFilter}
            onChange={(event) => setScopeFilter(event.target.value)}
          >
            <option value="all">All scopes ({formatCount(scopes.length)})</option>
            {scopes.map(([scope, count]) => (
              <option key={scope} value={scope}>
                {scope} ({formatCount(count)})
              </option>
            ))}
          </select>
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label="Filter by level"
          >
            <button
              type="button"
              className="dbg-btn h-6 gap-1 px-2 text-[10.5px]"
              aria-pressed={levelFilter === 'all'}
              onClick={() => setLevelFilter('all')}
            >
              All
              <span className="font-mono text-[10px] opacity-70">{formatCount(logs.length)}</span>
            </button>
            {LEVELS.map((level) => (
              <button
                key={level}
                type="button"
                className="dbg-btn h-6 gap-1 px-2 text-[10.5px]"
                aria-pressed={levelFilter === level}
                onClick={() => setLevelFilter(level)}
              >
                <span
                  className="inline-block size-1.5 rounded-full"
                  style={{ background: LEVEL_DOTS[level] }}
                />
                {LEVEL_LABELS[level]}
                <span className="font-mono text-[10px] opacity-70">
                  {formatCount(levelCounts[level])}
                </span>
              </button>
            ))}
          </div>
          {hasActiveFilters && (
            <button type="button" className="dbg-btn h-6 px-2 text-[10.5px]" onClick={resetFilters}>
              Reset filters
            </button>
          )}
        </div>
      </header>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-[#171a1e] px-3 py-1.5 font-mono text-[10px] text-muted-foreground">
        <span className="tabular-nums">
          showing newest {formatCount(visible.length)} of {formatCount(filtered.length)} filtered ·{' '}
          {countLabel}
          {dropped > 0 ? ` · ${formatCount(dropped)} dropped by ring limit` : ''}
        </span>
        <span className="flex items-center gap-2">
          {filtered.length > renderLimit && (
            <button
              type="button"
              className="dbg-btn h-5 px-1.5 text-[10px]"
              onClick={() => setRenderState({ key: filterKey, limit: renderLimit + RENDER_STEP })}
            >
              Load {formatCount(Math.min(RENDER_STEP, filtered.length - renderLimit))} older
            </button>
          )}
          <span className={connected ? '' : 'text-[var(--color-danger)]'}>
            {paused
              ? `paused · ${formatCount(pendingCount)} buffered`
              : connected
                ? 'stream connected'
                : 'stream offline'}
          </span>
        </span>
      </div>

      <div
        className={`${LOG_GRID} grid shrink-0 items-center gap-2 border-b border-border bg-[#15181c] px-2.5 py-1.5 font-mono text-[9.5px] font-semibold tracking-[0.12em] text-muted-foreground uppercase`}
      >
        <span>Time</span>
        <span className="text-center">Level</span>
        <span>Scope</span>
        <span>Message</span>
        <span aria-hidden="true" />
      </div>

      <div
        ref={listRef}
        onScroll={handleScroll}
        data-testid="debug-log-list"
        className="min-h-0 flex-1 overflow-y-auto"
      >
        {logs.length === 0 ? (
          <EmptyState
            icon={<Terminal className="size-4" />}
            title="No logs yet"
            detail="Main-process console output, uncaught errors, debug notifications and renderer logs will appear here as they happen."
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Search className="size-4" />}
            title="No logs match these filters"
            detail={`None of the ${formatCount(logs.length)} buffered entries match the current level, scope and search filters.`}
            action={
              <button type="button" className="dbg-btn mt-1 h-7" onClick={resetFilters}>
                Reset filters
              </button>
            }
          />
        ) : (
          visible.map((entry) => (
            <LogRow
              key={entry.id}
              entry={entry}
              expanded={expandedIds.has(entry.id)}
              onToggle={() => toggleExpanded(entry.id)}
            />
          ))
        )}
      </div>
    </section>
  )
}
