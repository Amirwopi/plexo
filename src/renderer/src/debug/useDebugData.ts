import type {
  DebugDiagnostics,
  DebugEvent,
  DebugLogEntry,
  DebugLogStats,
  DebugSnapshot
} from '@shared/debug'
import { useCallback, useEffect, useRef, useState } from 'react'

export interface DebugData {
  loading: boolean
  error: string | null
  diagnostics: DebugDiagnostics | null
  logs: DebugLogEntry[]
  logStats: DebugLogStats | null
  paused: boolean
  /** Logs received while paused; merged into `logs` when resumed. */
  pendingCount: number
  connected: boolean
  lastEventAt: number | null
  retry: () => void
  setPaused: (next: boolean) => void
  clearLogs: () => Promise<void>
}

function errorText(cause: unknown): string {
  try {
    return cause instanceof Error ? cause.message : String(cause)
  } catch {
    return 'Unknown error'
  }
}

/** Appends entries newer than what's shown, dedupes by id, keeps ids ascending and bounds the
 * result to the main-process ring size. */
function mergeLogs(
  current: DebugLogEntry[],
  incoming: DebugLogEntry[],
  limit: number
): DebugLogEntry[] {
  if (incoming.length === 0) return current
  const lastCurrent = current.length > 0 ? current[current.length - 1].id : 0
  const firstIncoming = incoming[0].id
  if (firstIncoming > lastCurrent) {
    const merged = [...current, ...incoming]
    return merged.length > limit ? merged.slice(merged.length - limit) : merged
  }
  const byId = new Map<number, DebugLogEntry>()
  for (const entry of current) byId.set(entry.id, entry)
  for (const entry of incoming) byId.set(entry.id, entry)
  const merged = [...byId.values()].sort((a, b) => a.id - b.id)
  return merged.length > limit ? merged.slice(merged.length - limit) : merged
}

/**
 * Owns the debug window's live state: one snapshot on mount plus pushed log batches, clear notices
 * and diagnostics refreshes. Everything is ordered by (log generation, log id) and
 * (diagnostics.generatedAt), so a live event racing the initial snapshot can never roll state back
 * or resurrect cleared logs.
 */
export function useDebugData(): DebugData {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [diagnostics, setDiagnostics] = useState<DebugDiagnostics | null>(null)
  const [logs, setLogs] = useState<DebugLogEntry[]>([])
  const [logStats, setLogStats] = useState<DebugLogStats | null>(null)
  const [paused, setPausedState] = useState(false)
  const [pendingCount, setPendingCount] = useState(0)
  const [connected, setConnected] = useState(false)
  const [lastEventAt, setLastEventAt] = useState<number | null>(null)

  const mountedRef = useRef(true)
  const pausedRef = useRef(false)
  const pendingRef = useRef<DebugLogEntry[]>([])
  const generationRef = useRef(0)
  const limitRef = useRef(2000)
  const loadSeqRef = useRef(0)

  const applyIncomingLogs = useCallback((entries: DebugLogEntry[], stats: DebugLogStats): void => {
    limitRef.current = stats.limit
    if (stats.generation < generationRef.current) return
    if (stats.generation > generationRef.current) {
      // A clear this window hasn't seen yet: drop everything from the older generation first.
      generationRef.current = stats.generation
      pendingRef.current = []
      setPendingCount(0)
      setLogs([])
    }
    setLogStats(stats)
    if (pausedRef.current) {
      pendingRef.current = mergeLogs(pendingRef.current, entries, stats.limit)
      setPendingCount(pendingRef.current.length)
    } else {
      setLogs((current) => mergeLogs(current, entries, stats.limit))
    }
  }, [])

  const applyEvent = useCallback(
    (event: DebugEvent): void => {
      setLastEventAt(Date.now())
      setConnected(true)
      if (event.type === 'diagnostics') {
        setDiagnostics((current) =>
          !current || event.diagnostics.generatedAt >= current.generatedAt
            ? event.diagnostics
            : current
        )
        return
      }
      if (event.type === 'logs-cleared') {
        const stats = event.stats
        limitRef.current = stats.limit
        if (stats.generation < generationRef.current) return
        generationRef.current = stats.generation
        pendingRef.current = []
        setPendingCount(0)
        setLogs([])
        setLogStats(stats)
        return
      }
      applyIncomingLogs(event.entries, event.stats)
    },
    [applyIncomingLogs]
  )

  const applySnapshot = useCallback((snapshot: DebugSnapshot): void => {
    const stats = snapshot.logStats
    limitRef.current = stats.limit
    setDiagnostics((current) =>
      !current || snapshot.generatedAt >= current.generatedAt ? snapshot : current
    )
    if (stats.generation >= generationRef.current) {
      if (stats.generation > generationRef.current) {
        generationRef.current = stats.generation
        pendingRef.current = []
        setPendingCount(0)
        setLogs(pausedRef.current ? [] : snapshot.logs)
      } else {
        setLogs((current) => mergeLogs(current, snapshot.logs, stats.limit))
      }
      setLogStats((current) => {
        if (!current || current.generation < stats.generation) return stats
        if (current.generation > stats.generation) return current
        return current.totalLogged >= stats.totalLogged ? current : stats
      })
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    // Subscribe before asking for the snapshot, so nothing logged in between is missed; the
    // generation/id ordering above makes the overlap harmless. State is only written from the
    // subscription and promise callbacks, never synchronously in this effect body.
    const unsubscribe = window.plexo.onDebugEvent(applyEvent)
    const seq = ++loadSeqRef.current
    void window.plexo.getDebugSnapshot().then(
      (snapshot) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return
        applySnapshot(snapshot)
        setConnected(true)
        setLastEventAt(Date.now())
        setLoading(false)
      },
      (cause: unknown) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return
        setError(errorText(cause))
        setConnected(false)
        setLoading(false)
      }
    )
    return () => {
      mountedRef.current = false
      unsubscribe()
    }
  }, [applyEvent, applySnapshot])

  const loadSnapshot = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const snapshot = await window.plexo.getDebugSnapshot()
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      applySnapshot(snapshot)
      setConnected(true)
      setLastEventAt(Date.now())
    } catch (cause) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      setError(errorText(cause))
      setConnected(false)
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false)
    }
  }, [applySnapshot])

  const retry = useCallback((): void => {
    void loadSnapshot()
  }, [loadSnapshot])

  const setPaused = useCallback((next: boolean): void => {
    if (pausedRef.current === next) return
    pausedRef.current = next
    setPausedState(next)
    if (!next) {
      const pending = pendingRef.current
      pendingRef.current = []
      setPendingCount(0)
      if (pending.length > 0) {
        setLogs((current) => mergeLogs(current, pending, limitRef.current))
      }
    }
  }, [])

  const clearLogs = useCallback(async (): Promise<void> => {
    const stats = await window.plexo.clearDebugLogs()
    // The 'logs-cleared' push normally arrives first; apply the invoke result too in case it
    // didn't, but never roll back a generation that has already moved on.
    if (stats.generation > generationRef.current) {
      generationRef.current = stats.generation
      pendingRef.current = []
      setPendingCount(0)
      setLogs([])
      setLogStats(stats)
    }
  }, [])

  return {
    loading,
    error,
    diagnostics,
    logs,
    logStats,
    paused,
    pendingCount,
    connected,
    lastEventAt,
    retry,
    setPaused,
    clearLogs
  }
}
