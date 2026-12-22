import { api } from './api'
import {
  BRIDGE_API,
  BRIDGE_DEADLINE_MS,
  BRIDGE_PORTS,
  type BridgeAddRequest,
  type BridgeHandoff,
  type BridgePing
} from '../../src/shared/browserBridge'
import type { BrowserContext, BrowserCookie } from '../../src/shared/types'

export type Reach = 'ok' | 'closed' | 'update'

export interface ProbeInfo {
  status: Reach
  port: number | null
  ping: BridgePing | null
}

let found: number | null = null
let cachedPing: BridgePing | null = null

/** Anything other than Plexo holding the port counts as closed. */
async function ask(port: number): Promise<ProbeInfo> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/ping`, {
      signal: AbortSignal.timeout(1500)
    })
    const ping = (await response.json()) as Partial<BridgePing>
    if (!response.ok || ping.app !== 'plexo' || typeof ping.version !== 'string') {
      return { status: 'closed', port: null, ping: null }
    }
    const status: Reach = ping.api === BRIDGE_API ? 'ok' : 'update'
    return { status, port, ping: ping as BridgePing }
  } catch {
    return { status: 'closed', port: null, ping: null }
  }
}

export function plexoPort(): number | null {
  return found
}

export function lastPing(): BridgePing | null {
  return cachedPing
}

export async function probePlexo(): Promise<ProbeInfo> {
  const answers = await Promise.all(BRIDGE_PORTS.map(ask))
  const ok = answers.find((entry) => entry.status === 'ok')
  if (ok) {
    found = ok.port
    cachedPing = ok.ping
    return ok
  }
  const update = answers.find((entry) => entry.status === 'update')
  found = null
  cachedPing = update?.ping ?? null
  return update ?? { status: 'closed', port: null, ping: null }
}

export async function reach(): Promise<Reach> {
  return (await probePlexo()).status
}

/** Plexo Ultra will take the download once confirmed (see BridgeHandoff). */
export interface Handoff {
  port: number
  token: string
}

/** kept: Plexo said no, or took too long. */
export async function send(request: BridgeAddRequest): Promise<Handoff | 'kept' | 'closed'> {
  // Asked first every time, so the sign-in only ever goes to a port that has just answered as
  // Plexo, never to another app that has since taken it.
  if ((await reach()) !== 'ok' || found === null) return 'closed'
  const port = found
  try {
    const response = await fetch(`http://127.0.0.1:${port}/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      // Past Plexo's own deadline: Plexo answers nothing once this has given up.
      signal: AbortSignal.timeout(BRIDGE_DEADLINE_MS + 2000)
    })
    if (!response.ok) return 'kept'
    const { token } = (await response.json()) as BridgeHandoff
    return { port, token }
  } catch (error) {
    return error instanceof DOMException && error.name === 'TimeoutError' ? 'kept' : 'closed'
  }
}

export async function confirm({ port, token }: Handoff): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(3000)
    })
    return response.ok
  } catch {
    return false
  }
}

/** Formats bytes/sec cleanly for popup and tooltip readouts. */
export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s'
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let value = bytesPerSec
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** Firefox names its containers and private windows; Chrome's incognito store is "1". */
export function storeOf(source: {
  incognito: boolean
  cookieStoreId?: string
}): string | undefined {
  return source.cookieStoreId ?? (source.incognito ? '1' : undefined)
}

type IsolatedCookie = chrome.cookies.Cookie & { firstPartyDomain?: string }

function hostOf(url: string | undefined): string[] {
  try {
    return url ? [new URL(url).hostname] : []
  } catch {
    return []
  }
}

/** Cookies for where the download starts and where its redirects end; Plexo sends each request
 * only the ones that match it. */
export async function browserContext(
  urls: readonly (string | undefined)[],
  storeId: string | undefined,
  referer: string | undefined
): Promise<BrowserContext> {
  const cookies = new Map<string, BrowserCookie>()
  const hosts = [...urls, referer].flatMap(hostOf)
  for (const url of new Set(urls)) {
    if (!url || !/^https?:/i.test(url)) continue
    const foundCookies = await api.cookies
      .getAll({ url, storeId })
      // Firefox with first-party isolation on refuses without firstPartyDomain. null reads every
      // site's copy, so only those kept for the download's own site or its page's are used.
      // Chrome refuses the key, so it's only tried second.
      .catch(async () => {
        const all = (await api.cookies.getAll({
          url,
          storeId,
          firstPartyDomain: null
        } as chrome.cookies.GetAllDetails)) as IsolatedCookie[]
        return all.filter(({ firstPartyDomain: site }) => {
          return !site || hosts.some((host) => host === site || host.endsWith(`.${site}`))
        })
      })
      .catch(() => [])
    for (const { name, value, domain, hostOnly, path, secure } of foundCookies) {
      cookies.set(`${domain}\n${path}\n${name}`, { name, value, domain, hostOnly, path, secure })
    }
  }
  return {
    cookies: [...cookies.values()],
    ...(referer && /^https?:/i.test(referer) && { referer }),
    userAgent: navigator.userAgent,
    name: browserName()
  }
}

function browserName(): string {
  const agent = navigator.userAgent
  if (/Firefox\//.test(agent)) return 'Firefox'
  if (/Edg\//.test(agent)) return 'Edge'
  if (/OPR\//.test(agent)) return 'Opera'
  if (/Vivaldi\//.test(agent)) return 'Vivaldi'
  if ('brave' in navigator) return 'Brave'
  return 'Chrome'
}

/** Only ever on a click: the browser asks the user whether to open the app. */
export async function wake(): Promise<boolean> {
  const tab = await api.tabs.create({ url: 'plexo://open' })
  let reached = false
  for (let tries = 0; tries < 20 && !reached; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    reached = (await reach()) === 'ok'
  }
  if (reached && tab.id !== undefined) await api.tabs.remove(tab.id).catch(() => {})
  return reached
}
