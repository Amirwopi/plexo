import type { DebugDiagnostics, DebugDownloadSummary } from '@shared/debug'
import { scheduleTime } from '@shared/downloadSchedule'
import {
  DEFAULT_SLOW_MODE_SPEED,
  type DownloadStatus,
  type HttpBackendDiagnostics
} from '@shared/types'
import { Activity, AlertTriangle, Cpu, HardDrive, Network, Server, Settings } from 'lucide-react'
import { formatBytes, formatSpeed, formatSpeedLimit } from '../utils/format'
import { prettyJson } from './format'

type PillTone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral' | 'accent'

const ENGINE_STATE_LABELS: Record<HttpBackendDiagnostics['engineState'], string> = {
  'not-found': 'Not found',
  loaded: 'Loaded (init unconfirmed)',
  initializing: 'Initializing',
  initialized: 'Initialized',
  failed: 'Failed'
}

function engineStateTone(state: HttpBackendDiagnostics['engineState']): PillTone {
  switch (state) {
    case 'initialized':
      return 'ok'
    case 'failed':
      return 'bad'
    case 'initializing':
    case 'loaded':
      return 'warn'
    case 'not-found':
      return 'neutral'
  }
}

function backendName(backend: 'rust' | 'typescript' | null): string {
  if (backend === null) return 'No transfer yet'
  return backend === 'rust' ? 'Rust' : 'TypeScript'
}

function downloadTone(status: DownloadStatus): PillTone {
  switch (status) {
    case 'downloading':
      return 'info'
    case 'queued':
      return 'neutral'
    case 'paused':
      return 'warn'
    case 'completed':
      return 'ok'
    case 'error':
      return 'bad'
    case 'cancelled':
      return 'neutral'
  }
}

function Pill({
  tone = 'neutral',
  children
}: {
  tone?: PillTone
  children: React.ReactNode
}): React.JSX.Element {
  return <span className={`dbg-pill dbg-pill--${tone}`}>{children}</span>
}

function Card({
  icon,
  title,
  badge,
  children
}: {
  icon: React.ReactNode
  title: string
  badge?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="flex min-w-0 flex-col rounded-xl border border-border bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]">
      <header className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2 text-[var(--text-secondary)]">
          {icon}
          <h2 className="truncate text-[11px] font-semibold tracking-[0.14em] uppercase">
            {title}
          </h2>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">{badge}</div>
      </header>
      <div className="min-w-0 px-3.5 py-2">{children}</div>
    </section>
  )
}

function Row({
  label,
  value,
  title,
  tone,
  mono = true
}: {
  label: string
  value: React.ReactNode
  title?: string
  tone?: 'ok' | 'warn' | 'bad'
  mono?: boolean
}): React.JSX.Element {
  const toneClass =
    tone === 'ok'
      ? 'text-[var(--color-success)]'
      : tone === 'warn'
        ? 'text-[#f0c27a]'
        : tone === 'bad'
          ? 'text-[var(--color-danger)]'
          : ''
  return (
    <div className="flex items-baseline justify-between gap-3 py-[2px]">
      <span className="shrink-0 text-[11.5px] text-[var(--text-secondary)]">{label}</span>
      <span
        className={`min-w-0 truncate text-right text-[12px] ${mono ? 'font-mono' : ''} ${toneClass}`}
        title={title}
      >
        {value}
      </span>
    </div>
  )
}

function ErrorLines({
  errors
}: {
  errors: { label: string; message: string | null | undefined }[]
}): React.JSX.Element | null {
  const present = errors.filter(
    (error): error is { label: string; message: string } =>
      typeof error.message === 'string' && error.message.length > 0
  )
  if (present.length === 0) return null
  return (
    <div className="mt-2 space-y-1.5 border-t border-border pt-2">
      {present.map((error) => (
        <p
          key={error.label}
          className="font-mono text-[10.5px] leading-relaxed break-words text-[var(--color-danger)] select-text"
        >
          <span className="mr-1.5 font-sans text-[9.5px] font-semibold tracking-[0.1em] text-[var(--text-secondary)] uppercase">
            {error.label}
          </span>
          {error.message}
        </p>
      ))}
    </div>
  )
}

function Warnings({ warnings }: { warnings: string[] }): React.JSX.Element {
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-lg border border-[rgba(216,164,76,0.4)] bg-[rgba(216,164,76,0.08)] px-3 py-2 text-[11.5px] leading-relaxed text-[#e7c58c]"
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0">
        <p className="font-semibold">Partial diagnostics</p>
        <ul className="mt-0.5 list-disc space-y-0.5 pl-4 font-mono text-[10.5px] select-text">
          {warnings.map((warning) => (
            <li key={warning} className="break-words">
              {warning}
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function ApplicationCard({ diagnostics }: { diagnostics: DebugDiagnostics }): React.JSX.Element {
  const { app } = diagnostics
  return (
    <Card
      icon={<Cpu className="size-3.5" />}
      title="Application"
      badge={
        <Pill tone={app.packaged ? 'accent' : 'info'}>
          {app.packaged ? 'Packaged' : 'Development'}
        </Pill>
      }
    >
      <Row label="Version" value={`v${app.version}`} />
      <Row label="Electron" value={app.electron} />
      <Row label="Chromium" value={app.chrome} />
      <Row label="Node" value={app.node} />
      <Row label="V8" value={app.v8} />
      <Row label="Platform" value={`${app.platform} · ${app.arch}`} />
      <Row label="OS release" value={app.osRelease} title={app.osRelease} />
    </Card>
  )
}

function HttpCard({ diagnostics }: { diagnostics: DebugDiagnostics }): React.JSX.Element {
  const http = diagnostics.http
  return (
    <Card
      icon={<Server className="size-3.5" />}
      title="HTTP engine"
      badge={
        http ? (
          <Pill tone={http.selectedBackend === 'rust' ? 'accent' : 'info'}>
            {backendName(http.selectedBackend)}
          </Pill>
        ) : (
          <Pill tone="bad">Unavailable</Pill>
        )
      }
    >
      {http ? (
        <>
          <Row label="Selected backend" value={backendName(http.selectedBackend)} />
          <Row
            label="Latest transfer used"
            value={backendName(http.backendUsed)}
            tone={
              http.backendUsed === 'typescript' && http.selectedBackend === 'rust'
                ? 'warn'
                : undefined
            }
          />
          <Row
            label="Fallback enabled"
            value={http.fallbackEnabled ? 'Yes' : 'No'}
            tone={http.fallbackEnabled ? undefined : 'warn'}
          />
          <Row label="Active HTTP transfers" value={String(http.activeCount)} />
          <Row
            label="Engine state"
            value={ENGINE_STATE_LABELS[http.engineState]}
            tone={
              engineStateTone(http.engineState) === 'bad'
                ? 'bad'
                : engineStateTone(http.engineState) === 'ok'
                  ? 'ok'
                  : undefined
            }
          />
          <ErrorLines
            errors={[
              { label: 'Fallback', message: http.fallbackReason },
              { label: 'Init', message: http.initializationError },
              { label: 'Last failure', message: http.lastBackendFailure ?? http.lastNativeError }
            ]}
          />
        </>
      ) : (
        <p className="text-[11.5px] leading-relaxed text-muted-foreground">
          HTTP diagnostics are unavailable for this snapshot.
        </p>
      )}
    </Card>
  )
}

function NativeCard({ diagnostics }: { diagnostics: DebugDiagnostics }): React.JSX.Element {
  const { native, http } = diagnostics
  const binding = http?.interfaceBinding ?? 'unknown'
  const bindingLabel =
    binding === 'available' ? 'Available' : binding === 'unavailable' ? 'Unavailable' : 'Unknown'
  const bindingTone: 'ok' | 'bad' | 'warn' =
    binding === 'available' ? 'ok' : binding === 'unavailable' ? 'bad' : 'warn'
  const initState = http?.engineState ?? null
  return (
    <Card
      icon={<HardDrive className="size-3.5" />}
      title="Native module"
      badge={
        <Pill tone={native.available ? 'ok' : 'bad'}>
          {native.available ? 'Available' : 'Unavailable'}
        </Pill>
      }
    >
      <Row label="Version" value={http?.nativeVersion ?? '—'} />
      <Row
        label="Init state"
        value={initState ? ENGINE_STATE_LABELS[initState] : 'Unknown'}
        tone={
          initState
            ? engineStateTone(initState) === 'bad'
              ? 'bad'
              : engineStateTone(initState) === 'ok'
                ? 'ok'
                : undefined
            : undefined
        }
      />
      <Row label="Interface binding" value={bindingLabel} tone={bindingTone} />
      <Row label="Platform" value={`${native.platform} · ${native.arch}`} />
      <Row
        label="Binary"
        value={native.binaryPath ?? '—'}
        title={native.binaryPath ?? undefined}
        mono
      />
      <ErrorLines
        errors={[
          { label: 'Load', message: native.loadError },
          { label: 'Init', message: http?.initializationError },
          {
            label: 'Native',
            message:
              http?.lastNativeError && http.lastNativeError !== http.lastBackendFailure
                ? http.lastNativeError
                : null
          }
        ]}
      />
    </Card>
  )
}

function DownloadItem({ item }: { item: DebugDownloadSummary }): React.JSX.Element {
  const percent =
    item.totalBytes > 0
      ? Math.min(100, Math.max(0, (item.bytesDownloaded / item.totalBytes) * 100))
      : null
  const failingNetworks = item.networks.filter(
    (network) => network.error || network.status === 'failed'
  )
  return (
    <li className="rounded-md border border-border bg-[#14171b] px-2.5 py-2">
      <div className="flex items-center gap-2">
        <span className="dbg-pill dbg-pill--neutral px-1.5 py-0 text-[9px]">{item.kind}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium" title={item.fileName}>
          {item.fileName}
        </span>
        <Pill tone={downloadTone(item.status)}>{item.status}</Pill>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10.5px] text-muted-foreground">
        <span className="min-w-0 truncate">
          {formatBytes(item.bytesDownloaded)}
          {item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : ''}
          {percent !== null ? ` · ${percent.toFixed(1)}%` : ''}
          {item.status === 'downloading' && item.speedBytesPerSec > 0
            ? ` · ${formatSpeed(item.speedBytesPerSec, 'bytes')}`
            : ''}
        </span>
        <span className="shrink-0">
          {item.networks.length} net{item.networks.length === 1 ? '' : 's'}
          {failingNetworks.length > 0 ? ` · ${failingNetworks.length} failing` : ''}
        </span>
      </div>
      {percent !== null && (
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--track-bg)]">
          <div
            className={`h-full rounded-full ${item.status === 'error' ? 'bg-[var(--color-danger)]' : 'bg-[var(--color-accent)]'}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      {item.error && (
        <p className="mt-1 font-mono text-[10.5px] leading-relaxed break-words text-[var(--color-danger)] select-text">
          {item.error}
        </p>
      )}
    </li>
  )
}

function DownloadsCard({ diagnostics }: { diagnostics: DebugDiagnostics }): React.JSX.Element {
  const downloads = diagnostics.downloads
  const tiles: { label: string; value: number; accent?: boolean }[] = [
    { label: 'Active', value: downloads.active, accent: true },
    { label: 'Running', value: downloads.downloading },
    { label: 'Queued', value: downloads.queued },
    { label: 'Paused', value: downloads.paused },
    { label: 'Failed', value: downloads.failed }
  ]
  const unfinished = downloads.items.filter(
    (item) => item.status !== 'completed' && item.status !== 'cancelled'
  )
  return (
    <Card
      icon={<Activity className="size-3.5" />}
      title="Downloads"
      badge={
        <Pill tone={downloads.active > 0 ? 'ok' : 'neutral'}>
          {downloads.active > 0 ? `${downloads.active} active` : 'Idle'}
        </Pill>
      }
    >
      <div className="grid grid-cols-5 gap-1.5">
        {tiles.map((tile) => (
          <div
            key={tile.label}
            className={`rounded-md border px-1.5 py-1.5 text-center ${
              tile.accent && tile.value > 0
                ? 'border-[rgba(216,164,76,0.4)] bg-[rgba(216,164,76,0.08)]'
                : 'border-border bg-[#14171b]'
            }`}
          >
            <div
              className={`font-mono text-[15px] leading-none font-semibold tabular-nums ${
                tile.accent && tile.value > 0 ? 'text-[#f1c77f]' : 'text-foreground'
              }`}
            >
              {tile.value}
            </div>
            <div className="mt-1 text-[8.5px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
              {tile.label}
            </div>
          </div>
        ))}
      </div>
      <div className="mt-2.5">
        {unfinished.length === 0 ? (
          <p className="text-[11.5px] text-muted-foreground">
            No downloads in flight.{' '}
            {downloads.completed > 0 ? `${downloads.completed} completed.` : ''}
          </p>
        ) : (
          <ul className="dbg-scroll max-h-[158px] space-y-1.5 overflow-y-auto pr-1">
            {unfinished.map((item) => (
              <DownloadItem key={item.id} item={item} />
            ))}
          </ul>
        )}
      </div>
      <p className="mt-2 border-t border-border pt-1.5 font-mono text-[10px] text-muted-foreground">
        tracked {downloads.total} · completed {downloads.completed} · cancelled{' '}
        {downloads.cancelled}
      </p>
    </Card>
  )
}

function ProxiesCard({ diagnostics }: { diagnostics: DebugDiagnostics }): React.JSX.Element {
  const proxies = diagnostics.proxies
  return (
    <Card
      icon={<Network className="size-3.5" />}
      title="Proxy profiles"
      badge={<Pill tone={proxies.length > 0 ? 'info' : 'neutral'}>{proxies.length}</Pill>}
    >
      {proxies.length === 0 ? (
        <p className="text-[11.5px] text-muted-foreground">No proxy profiles configured.</p>
      ) : (
        <ul className="dbg-scroll max-h-[196px] space-y-1.5 overflow-y-auto pr-1">
          {proxies.map((profile) => (
            <li
              key={profile.id}
              className="rounded-md border border-border bg-[#14171b] px-2.5 py-1.5"
            >
              <div className="flex items-center gap-2">
                <Pill tone={profile.type === 'socks5' ? 'info' : 'neutral'}>{profile.type}</Pill>
                <span
                  className="min-w-0 flex-1 truncate text-[12px] font-medium"
                  title={profile.name ?? profile.host}
                >
                  {profile.name ?? profile.host}
                </span>
                <Pill tone={profile.enabled ? 'ok' : 'neutral'}>
                  {profile.enabled ? 'Enabled' : 'Disabled'}
                </Pill>
              </div>
              <div className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground">
                {profile.host}:{profile.port}
                {profile.username ? ` · user ${profile.username}` : ''}
                {profile.hasPassword ? ' · password saved' : ' · no password'}
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 border-t border-border pt-1.5 font-mono text-[10px] text-muted-foreground">
        passwords are never included
      </p>
    </Card>
  )
}

function SettingsCard({ diagnostics }: { diagnostics: DebugDiagnostics }): React.JSX.Element {
  const settings = diagnostics.settings
  const speedUnit = settings?.speedUnit ?? 'bytes'
  const schedule = settings?.downloadSchedule
  const networkPreferences = Object.values(settings?.networkPreferences ?? {})
  return (
    <Card
      icon={<Settings className="size-3.5" />}
      title="Settings (sanitized)"
      badge={<Pill tone="ok">No secrets</Pill>}
    >
      {settings ? (
        <>
          <Row
            label="HTTP backend"
            value={
              settings.httpBackend === 'rust'
                ? 'Rust'
                : settings.httpBackend === 'typescript'
                  ? 'TypeScript'
                  : 'Not set (app default)'
            }
          />
          <Row label="HTTP fallback" value={settings.httpFallback === false ? 'Off' : 'On'} />
          <Row label="Downloads at once" value={String(settings.downloadsAtOnce ?? 2)} />
          <Row
            label="Speed limit"
            value={
              settings.speedLimit ? formatSpeedLimit(settings.speedLimit, speedUnit) : 'Unlimited'
            }
          />
          <Row
            label="Slow mode"
            value={
              settings.slowMode
                ? `On · ${formatSpeedLimit(settings.slowModeSpeed ?? DEFAULT_SLOW_MODE_SPEED, speedUnit)}`
                : 'Off'
            }
          />
          <Row label="Speed unit" value={speedUnit === 'bits' ? 'Mbps (bits)' : 'MB/s (bytes)'} />
          <Row label="Theme" value={settings.themeSource ?? 'Not set'} />
          <Row label="Auto-update" value={settings.autoUpdate === false ? 'Off' : 'On'} />
          <Row
            label="Download schedule"
            value={
              schedule?.enabled
                ? `${scheduleTime(schedule.startMinute)}–${scheduleTime(schedule.endMinute)}`
                : schedule
                  ? 'Off'
                  : 'Not set'
            }
          />
          <Row label="Network overrides" value={String(networkPreferences.length)} />
          <Row
            label="Proxied networks"
            value={String(
              networkPreferences.filter((preference) => preference.proxy?.enabled === true).length
            )}
          />
          <Row
            label="Telegram proxy"
            value={settings.telegramProxyProfileId ? 'Assigned' : 'None'}
          />
          <Row label="Torrent proxy" value={settings.torrentProxyProfileId ? 'Assigned' : 'None'} />
          <details className="dbg-json-details mt-2 border-t border-border pt-2">
            <summary className="text-[10.5px] text-muted-foreground select-none hover:text-foreground">
              Sanitized settings JSON
            </summary>
            <pre className="dbg-detail-pre mt-2 max-h-40 overflow-auto">{prettyJson(settings)}</pre>
          </details>
        </>
      ) : (
        <p className="text-[11.5px] text-muted-foreground">
          Settings could not be read for this snapshot.
        </p>
      )}
    </Card>
  )
}

function OverviewSkeleton(): React.JSX.Element {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <div
          key={index}
          className="h-[176px] animate-pulse rounded-xl border border-border bg-card"
        />
      ))}
    </div>
  )
}

export function Overview({
  diagnostics,
  loading
}: {
  diagnostics: DebugDiagnostics | null
  loading: boolean
}): React.JSX.Element {
  if (!diagnostics) {
    return loading ? (
      <OverviewSkeleton />
    ) : (
      <p className="rounded-xl border border-border bg-card px-4 py-3 text-[12px] text-muted-foreground">
        No diagnostics loaded yet.
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      {diagnostics.warnings.length > 0 && <Warnings warnings={diagnostics.warnings} />}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
        <ApplicationCard diagnostics={diagnostics} />
        <HttpCard diagnostics={diagnostics} />
        <NativeCard diagnostics={diagnostics} />
        <DownloadsCard diagnostics={diagnostics} />
        <ProxiesCard diagnostics={diagnostics} />
        <SettingsCard diagnostics={diagnostics} />
      </div>
    </div>
  )
}
