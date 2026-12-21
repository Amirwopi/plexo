import type { HttpBackendDiagnostics } from '@shared/types'
import { useEffect, useState } from 'react'
import { describeError } from '../utils/format'
import { Button } from './ui/button'
import { Switch } from './ui/switch'

const ENGINE_STATES: Record<HttpBackendDiagnostics['engineState'], string> = {
  'not-found': 'Not found',
  loaded: 'Loaded; initialization not confirmed',
  initializing: 'Initializing',
  initialized: 'Initialized',
  failed: 'Initialization failed'
}

export function HttpBackendPage(): React.JSX.Element {
  const [diagnostics, setDiagnostics] = useState<HttpBackendDiagnostics | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = async (): Promise<void> => {
    try {
      setDiagnostics(await window.plexo.httpDiagnostics())
      setError(null)
    } catch (cause) {
      setError(describeError(cause))
    }
  }

  useEffect(() => {
    let active = true
    void window.plexo.httpDiagnostics().then(
      (next) => {
        if (!active) return
        setDiagnostics(next)
        setError(null)
      },
      (cause: unknown) => {
        if (active) setError(describeError(cause))
      }
    )
    return () => {
      active = false
    }
  }, [])

  const change = async (patch: {
    httpBackend?: 'rust' | 'typescript'
    httpFallback?: boolean
  }): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.plexo.updateSettings(patch)
      await refresh()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid gap-4">
      <div>
        <h2 className="font-semibold">HTTP engine</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Rust is the default HTTP engine on Windows x64 and Linux x64. TypeScript remains available
          as the reference backend and as the fallback for unsupported limits or request options;
          routing errors never silently switch backends.
        </p>
      </div>
      {diagnostics ? (
        <>
          <section className="grid gap-2 rounded-lg border border-border p-3 text-sm">
            <div className="flex justify-between gap-3">
              <span>Selected backend</span>
              <strong>{diagnostics.selectedBackend === 'rust' ? 'Rust' : 'TypeScript'}</strong>
            </div>
            <div className="flex justify-between gap-3">
              <span>Backend used by latest transfer</span>
              <strong>
                {diagnostics.backendUsed === null
                  ? 'No current transfer'
                  : diagnostics.backendUsed === 'rust'
                    ? 'Rust'
                    : 'TypeScript'}
              </strong>
            </div>
            <div className="flex justify-between gap-3">
              <span>Native module</span>
              <strong>{diagnostics.nativeAvailable ? 'Available' : 'Unavailable'}</strong>
            </div>
            <div className="flex justify-between gap-3">
              <span>Engine state</span>
              <strong>{ENGINE_STATES[diagnostics.engineState]}</strong>
            </div>
            <div className="flex justify-between gap-3">
              <span>Interface binding</span>
              <strong>{diagnostics.interfaceBinding}</strong>
            </div>
            <div className="flex justify-between gap-3">
              <span>Active HTTP transfers</span>
              <strong>{diagnostics.activeCount}</strong>
            </div>
            {diagnostics.nativeVersion && (
              <div className="flex justify-between gap-3">
                <span>Native version</span>
                <strong className="font-mono">{diagnostics.nativeVersion}</strong>
              </div>
            )}
            {(diagnostics.initializationError || diagnostics.lastBackendFailure) && (
              <div className="grid gap-1 border-t border-border pt-2">
                {diagnostics.initializationError && (
                  <p className="break-words text-destructive">
                    Initialization: {diagnostics.initializationError}
                  </p>
                )}
                {diagnostics.lastBackendFailure && (
                  <p className="break-words text-destructive">
                    Last backend failure: {diagnostics.lastBackendFailure}
                  </p>
                )}
              </div>
            )}
            {diagnostics.fallbackReason && (
              <p className="break-words border-t border-border pt-2 text-muted-foreground">
                Fallback reason: {diagnostics.fallbackReason}
              </p>
            )}
          </section>
          <label className="flex items-center justify-between gap-3 text-sm">
            HTTP backend
            <select
              aria-label="HTTP backend"
              className="rounded-md border border-input bg-background px-2 py-1.5"
              disabled={busy}
              value={diagnostics.selectedBackend}
              onChange={(event) =>
                void change({ httpBackend: event.target.value as 'rust' | 'typescript' })
              }
            >
              <option value="rust">Rust (default)</option>
              <option value="typescript">TypeScript (reference backend)</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-3 text-sm">
            Allow TypeScript fallback for unsupported capabilities or non-routing start failures
            <Switch
              checked={diagnostics.fallbackEnabled}
              disabled={busy}
              onCheckedChange={(httpFallback) => void change({ httpFallback })}
            />
          </label>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Fallback is never used when the selected interface or proxy route cannot be verified, or
            after a native operation has started. Proxy credentials and request secrets are not
            shown here.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => void refresh()}
            >
              Refresh diagnostics
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => void window.plexo.openDebugWindow().catch(() => {})}
            >
              Open Advanced Debug
            </Button>
          </div>
        </>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          Loading HTTP diagnostics…
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
