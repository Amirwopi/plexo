import type { ProxyProfileInput, ProxyProfileSummary } from '@shared/types'
import { useEffect, useState } from 'react'
import { describeError } from '../utils/format'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Switch } from './ui/switch'

const blank = (): ProxyProfileInput => ({ type: 'http', host: '', port: 8080, enabled: true })

export function ProxyProfilesPage(): React.JSX.Element {
  const [profiles, setProfiles] = useState<ProxyProfileSummary[]>([])
  const [draft, setDraft] = useState<ProxyProfileInput>(blank())
  const [auth, setAuth] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const refresh = async (): Promise<void> => {
    try {
      setProfiles(await window.plexo.listProxyProfiles())
      setError(null)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    let mounted = true
    void window.plexo.listProxyProfiles().then(
      (items) => {
        if (mounted) {
          setProfiles(items)
          setError(null)
          setLoading(false)
        }
      },
      (cause) => {
        if (mounted) {
          setError(describeError(cause))
          setLoading(false)
        }
      }
    )
    return () => {
      mounted = false
    }
  }, [])
  const field = (patch: Partial<ProxyProfileInput>): void =>
    setDraft((current) => ({ ...current, ...patch }))
  const edit = (profile: ProxyProfileSummary): void => {
    setDraft({
      id: profile.id,
      name: profile.name,
      type: profile.type,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      enabled: profile.enabled
    })
    setAuth(Boolean(profile.username || profile.hasPassword))
    setError(null)
    setNotice(null)
  }
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const input: ProxyProfileInput = {
        ...draft,
        ...(auth ? {} : { username: undefined, password: '' })
      }
      if (auth && draft.password === '') delete input.password // an empty edit preserves an existing secret
      const result = await window.plexo.validateProxyProfile(input)
      if (!result.valid) throw new Error('Proxy profile validation failed.')
      await window.plexo.saveProxyProfile(input)
      setDraft(blank())
      setAuth(false)
      setNotice(
        'Profile saved. Validation checks configuration only; it does not test connectivity or route downloads.'
      )
      await refresh()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }
  const remove = async (id: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await window.plexo.deleteProxyProfile(id)
      if (draft.id === id) {
        setDraft(blank())
        setAuth(false)
      }
      await refresh()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }
  const cancelEdit = (): void => {
    setDraft(blank())
    setAuth(false)
    setError(null)
    setNotice(null)
  }
  return (
    <div className="grid content-start gap-4">
      <header>
        <h2 className="font-semibold">Proxy profiles</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage saved HTTP, HTTPS, SOCKS4 and SOCKS5 proxy profiles. Validation checks fields only;
          credentials stay encrypted in the main process and are never shown here.
        </p>
      </header>
      {error && (
        <p
          role="alert"
          className="rounded-md border border-destructive/40 p-2 text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {notice && (
        <p
          role="status"
          className="rounded-md border border-border p-2 text-sm text-muted-foreground"
        >
          {notice}
        </p>
      )}
      <section className="grid gap-2" aria-label="Configured proxy profiles">
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading profiles…</p>
        ) : profiles.length === 0 ? (
          <p className="text-sm text-muted-foreground">No profiles configured.</p>
        ) : (
          profiles.map((profile) => (
            <article
              key={profile.id}
              className="flex items-center gap-3 rounded-lg border border-border p-3"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{profile.name || profile.host}</p>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {profile.type.toUpperCase()} · {profile.host}:{profile.port}
                  {profile.username ? ' · Authentication configured' : ''}
                </p>
              </div>
              <span className="text-xs text-muted-foreground">
                {profile.enabled ? 'Enabled' : 'Disabled'}
              </span>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => edit(profile)}
              >
                Edit
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => void remove(profile.id)}
              >
                Delete
              </Button>
            </article>
          ))
        )}
      </section>
      <section
        className="grid gap-3 border-t border-border pt-4"
        aria-label={draft.id ? 'Edit proxy profile' : 'New proxy profile'}
      >
        <h3 className="text-sm font-semibold">{draft.id ? 'Edit profile' : 'Add profile'}</h3>
        <div className="grid grid-cols-[1fr_2fr_100px] gap-2">
          <label className="grid gap-1 text-xs text-muted-foreground">
            Protocol
            <select
              aria-label="Proxy protocol"
              className="h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground"
              value={draft.type}
              onChange={(event) => field({ type: event.target.value as ProxyProfileInput['type'] })}
            >
              <option value="http">HTTP</option>
              <option value="https">HTTPS</option>
              <option value="socks4">SOCKS4</option>
              <option value="socks5">SOCKS5</option>
            </select>
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            Host
            <Input
              aria-label="Proxy host"
              value={draft.host}
              onChange={(event) => field({ host: event.target.value })}
              autoComplete="off"
            />
          </label>
          <label className="grid gap-1 text-xs text-muted-foreground">
            Port
            <Input
              aria-label="Proxy port"
              type="number"
              min="1"
              max="65535"
              value={draft.port}
              onChange={(event) => field({ port: Number(event.target.value) })}
            />
          </label>
        </div>
        <label className="grid gap-1 text-xs text-muted-foreground">
          Name (optional)
          <Input
            aria-label="Profile name"
            value={draft.name ?? ''}
            onChange={(event) => field({ name: event.target.value })}
            maxLength={80}
          />
        </label>
        <label className="flex items-center justify-between gap-3 text-sm">
          Use authentication
          <Switch checked={auth} onCheckedChange={(checked) => setAuth(checked)} />
        </label>
        {auth && (
          <div className="grid grid-cols-2 gap-2">
            <label className="grid gap-1 text-xs text-muted-foreground">
              Username
              <Input
                aria-label="Proxy username"
                value={draft.username ?? ''}
                onChange={(event) => field({ username: event.target.value })}
                autoComplete="off"
              />
            </label>
            <label className="grid gap-1 text-xs text-muted-foreground">
              Password
              <Input
                aria-label="Proxy password"
                type="password"
                value={draft.password ?? ''}
                onChange={(event) => field({ password: event.target.value })}
                autoComplete="new-password"
                placeholder={draft.id ? 'Leave blank to keep saved password' : ''}
              />
            </label>
          </div>
        )}
        <label className="flex items-center justify-between gap-3 text-sm">
          Enabled
          <Switch checked={draft.enabled} onCheckedChange={(enabled) => field({ enabled })} />
        </label>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            disabled={busy || !draft.id}
            onClick={cancelEdit}
          >
            Clear
          </Button>
          <Button type="button" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : draft.id ? 'Save changes' : 'Add profile'}
          </Button>
        </div>
      </section>
    </div>
  )
}
