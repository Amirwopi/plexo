import type { BrowserContext, ProxyType } from './types'

// The extension imports this file too, so Plexo Ultra and the extension can't drift apart.

/** Plexo listens on the first that's free and the extension tries them all, so a port another app
 * holds needs no setting. */
export const BRIDGE_PORTS = [19288, 19289, 19290] as const
/** Raised when an older extension or Plexo couldn't follow a change to /ping or /add. */
export const BRIDGE_API = 1
/** The extension waits a little longer than this, and Plexo adds nothing once it has given up,
 * so a download never ends up in both. */
export const BRIDGE_DEADLINE_MS = 8000

/** Sanitized summary of an enabled saved proxy profile (credentials are never sent over the bridge). */
export interface BridgeProxySummary {
  id: string
  name: string
  type: ProxyType
  host: string
  port: number
}

/** Live download activity summary displayed in the browser extension popup & toolbar badge. */
export interface BridgeDownloadsSummary {
  activeCount: number
  runningCount: number
  queuedCount: number
  totalSpeedBytesPerSec: number
  httpBackend: 'rust' | 'typescript'
}

export interface BridgePing {
  app: 'plexo'
  name?: string
  version: string
  api: number
  proxyProfiles?: BridgeProxySummary[]
  downloads?: BridgeDownloadsSummary
}

export type BridgeProxyMode = 'network' | 'direct' | 'proxy'

/** 200 with a BridgeHandoff: Plexo will take it. 422: the browser keeps it. Never held past the
 * deadline: Chrome stops an extension's service worker when a fetch takes over 30 s. */
export interface BridgeAddRequest {
  url: string
  browser?: BrowserContext
  pageUrl?: string
  minBytes?: number
  /** The name the browser picked: only it saw a link's download attribute. */
  fileName?: string
  /** Proxy routing choice requested by the extension ('network' | 'direct' | 'proxy'). */
  proxyMode?: BridgeProxyMode
  /** Saved proxy profile id when proxyMode === 'proxy'. */
  proxyProfileId?: string
  /** True for explicit user actions (right-click / Quick Send) so a probe failure still hands the
   * link to New Download instead of silently dropping it. */
  manual?: boolean
}

/** Plexo shows the download only once POST /confirm brings this back: the extension confirms
 * after the browser's copy is really gone, since it can finish before it's cancelled. Unconfirmed,
 * it expires and Plexo shows nothing, so a download never ends up in both. */
export interface BridgeHandoff {
  token: string
}
