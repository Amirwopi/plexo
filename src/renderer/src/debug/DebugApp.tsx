import { AlertTriangle, Bug, RefreshCw, ShieldCheck } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { formatClock, formatCount } from './format'
import { LogsPanel, type DebugToast } from './LogsPanel'
import { Overview } from './Overview'
import { useDebugData } from './useDebugData'

function ToastView({ toast }: { toast: DebugToast }): React.JSX.Element {
  const tone =
    toast.kind === 'error'
      ? 'border-[rgba(240,120,120,0.45)] bg-[#2a1717] text-[#ffb0b0]'
      : toast.kind === 'success'
        ? 'border-[rgba(88,183,166,0.45)] bg-[#142421] text-[#8fd9ca]'
        : 'border-[#3a414a] bg-[#1f2328] text-foreground'
  return (
    <div
      role="status"
      className={`fixed right-4 bottom-10 z-50 max-w-[min(540px,calc(100vw-2rem))] rounded-lg border px-3 py-2 text-[11.5px] leading-relaxed shadow-xl ${tone}`}
    >
      <span className="break-all select-text">{toast.message}</span>
    </div>
  )
}

export function DebugApp(): React.JSX.Element {
  const data = useDebugData()
  const [toast, setToast] = useState<DebugToast | null>(null)
  const toastTimer = useRef<number | null>(null)

  const notify = useCallback((next: DebugToast): void => {
    setToast(next)
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(
      () => {
        toastTimer.current = null
        setToast(null)
      },
      next.kind === 'error' ? 7000 : 4000
    )
  }, [])

  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current)
    },
    []
  )

  const statusLabel = data.paused
    ? 'Paused'
    : data.connected
      ? 'Live'
      : data.loading
        ? 'Connecting'
        : 'Offline'
  const statusClass = data.paused
    ? 'dbg-paused text-[#f0c27a]'
    : data.connected
      ? 'dbg-live text-[#7ad3c1]'
      : data.loading
        ? 'text-muted-foreground'
        : 'dbg-offline text-[var(--color-danger)]'

  return (
    <div className="dbg-shell flex h-full flex-col bg-background font-sans text-foreground">
      <header className="relative flex h-11 shrink-0 items-center justify-between border-b border-border bg-[#15181c] pr-[150px] pl-4 [-webkit-app-region:drag]">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-[var(--color-accent)]">
            <Bug className="size-3.5" />
          </span>
          <div className="flex min-w-0 items-baseline gap-2">
            <h1 className="truncate text-[13px] font-semibold tracking-tight">Advanced Debug</h1>
            <span className="hidden truncate text-[10px] font-semibold tracking-[0.16em] text-muted-foreground uppercase sm:inline">
              Plexo Developer Console
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2.5 font-mono text-[10.5px] text-muted-foreground">
          <span className="hidden tabular-nums xl:inline">
            diag {data.diagnostics ? formatClock(data.diagnostics.generatedAt) : '—'}
          </span>
          <span
            className={`${statusClass} inline-flex items-center gap-1.5 rounded-full border border-border bg-[#15181c] px-2 py-0.5 text-[9.5px] font-semibold tracking-[0.12em] uppercase`}
          >
            <span className="dbg-dot" />
            {statusLabel}
          </span>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
        {data.error && (
          <div
            role="alert"
            className="flex shrink-0 items-start justify-between gap-3 rounded-lg border border-[rgba(240,120,120,0.4)] bg-[rgba(240,120,120,0.08)] px-3 py-2 text-[11.5px] text-[#ffb0b0]"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0">
                <p className="font-semibold">
                  {data.diagnostics
                    ? 'Live debug update failed'
                    : 'Could not load the debug snapshot'}
                </p>
                <p className="mt-0.5 font-mono text-[10.5px] break-words select-text">
                  {data.error}
                </p>
              </div>
            </div>
            <button
              type="button"
              className="dbg-btn h-7 shrink-0"
              onClick={data.retry}
              disabled={data.loading}
            >
              <RefreshCw className={`size-3 ${data.loading ? 'animate-spin' : ''}`} />
              Retry
            </button>
          </div>
        )}

        <div className="dbg-scroll max-h-[calc(100%-276px)] min-h-0 shrink-0 overflow-y-auto pr-1 pb-1">
          <Overview diagnostics={data.diagnostics} loading={data.loading} />
        </div>

        <LogsPanel
          logs={data.logs}
          logStats={data.logStats}
          paused={data.paused}
          pendingCount={data.pendingCount}
          connected={data.connected}
          onSetPaused={data.setPaused}
          onClear={data.clearLogs}
          onNotify={notify}
        />
      </main>

      <footer className="flex h-7 shrink-0 items-center justify-between gap-4 border-t border-border bg-[#15181c] px-4 font-mono text-[11px] text-[var(--text-secondary)]">
        <div className="flex min-w-0 items-center gap-3 overflow-hidden whitespace-nowrap tabular-nums">
          <span>
            buffer{' '}
            {data.logStats
              ? `${formatCount(data.logStats.size)} / ${formatCount(data.logStats.limit)}`
              : '—'}
          </span>
          <span className="hidden sm:inline">
            logged {data.logStats ? formatCount(data.logStats.totalLogged) : '—'}
          </span>
          <span className={data.logStats && data.logStats.droppedCount > 0 ? 'text-[#f0c27a]' : ''}>
            dropped {data.logStats ? formatCount(data.logStats.droppedCount) : '—'}
          </span>
          <span className="hidden md:inline">
            gen {data.logStats ? data.logStats.generation : '—'}
          </span>
          {data.lastEventAt !== null && (
            <span className="hidden lg:inline">event {formatClock(data.lastEventAt)}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ShieldCheck className="size-3 text-[var(--color-success)]" />
          <span>secrets redacted on write</span>
        </div>
      </footer>

      {toast && <ToastView toast={toast} />}
    </div>
  )
}
