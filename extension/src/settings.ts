import { api } from './api'
import type { BridgeProxyMode } from '../../src/shared/browserBridge'

export interface Settings {
  capture: boolean
  sites: string[]
  skipSmall: boolean
  minMegabytes: number
  /** Lowercase dot-free file extensions to skip on automatic capture (e.g. "html", "pdf"). */
  ignoredExtensions: string[]
  /** 'network' (per-network proxy), 'direct' (no proxy), or a saved Plexo Ultra proxy profile id. */
  proxyChoice: string
}

const DEFAULTS: Settings = {
  capture: true,
  sites: [],
  skipSmall: false,
  minMegabytes: 1,
  ignoredExtensions: [],
  proxyChoice: 'network'
}

export async function loadSettings(): Promise<Settings> {
  const stored = (await api.storage.local.get(DEFAULTS)) as Partial<Settings>
  return {
    capture: typeof stored.capture === 'boolean' ? stored.capture : DEFAULTS.capture,
    sites: Array.isArray(stored.sites) ? stored.sites : DEFAULTS.sites,
    skipSmall: typeof stored.skipSmall === 'boolean' ? stored.skipSmall : DEFAULTS.skipSmall,
    minMegabytes:
      typeof stored.minMegabytes === 'number' && stored.minMegabytes >= 1
        ? stored.minMegabytes
        : DEFAULTS.minMegabytes,
    ignoredExtensions: Array.isArray(stored.ignoredExtensions)
      ? stored.ignoredExtensions
      : DEFAULTS.ignoredExtensions,
    proxyChoice:
      typeof stored.proxyChoice === 'string' && stored.proxyChoice.length > 0
        ? stored.proxyChoice
        : DEFAULTS.proxyChoice
  }
}

export function saveSettings(patch: Partial<Settings>): Promise<void> {
  return api.storage.local.set(patch)
}

/** The site rule typed or pasted ("https://Drive.Google.com/x", "*.example.com"), or null. */
export function siteOf(input: string): string | null {
  const text = input.trim().toLowerCase().replace(/^\*\./, '')
  try {
    const host = new URL(/^[a-z]+:\/\//.test(text) ? text : `https://${text}`).hostname
    return host.includes('.') || host === 'localhost' ? host : null
  } catch {
    return null
  }
}

export function excluded(sites: readonly string[], urls: readonly (string | undefined)[]): boolean {
  return urls.some((url) => {
    if (!url) return false
    let host: string
    try {
      host = new URL(url).hostname
    } catch {
      return false
    }
    return sites.some((site) => host === site || host.endsWith(`.${site}`))
  })
}

/** Normalizes a file extension rule (".PDF" -> "pdf"), or null if invalid. */
export function normalizeExtension(input: string): string | null {
  const cleaned = input.trim().toLowerCase().replace(/^\.+/, '')
  return /^[a-z0-9]{1,12}$/.test(cleaned) ? cleaned : null
}

/** Extracts the lowercase extension from a filename or URL pathname, if any. */
export function extensionOf(fileName?: string, url?: string): string | null {
  const fromName = fileName?.trim().split(/[\\/]/).pop() ?? ''
  const nameMatch = /\.([a-z0-9]{1,12})$/i.exec(fromName)
  if (nameMatch) return nameMatch[1].toLowerCase()
  if (!url) return null
  try {
    const segment = new URL(url).pathname.split('/').pop() ?? ''
    const urlMatch = /\.([a-z0-9]{1,12})$/i.exec(segment)
    return urlMatch ? urlMatch[1].toLowerCase() : null
  } catch {
    return null
  }
}

export function excludedExtension(
  ignoredExtensions: readonly string[],
  fileName?: string,
  url?: string
): boolean {
  if (ignoredExtensions.length === 0) return false
  const ext = extensionOf(fileName, url)
  return ext !== null && ignoredExtensions.includes(ext)
}

/** Extracts a direct http(s) or magnet URL from user input or highlighted text. */
export function extractDirectUrl(input: string | undefined): string | null {
  if (!input) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  const magnet = /\bmagnet:\?[^\s"'<>]+/i.exec(trimmed)
  if (magnet) return magnet[0]
  const http = /\bhttps?:\/\/[^\s"'<>]+/i.exec(trimmed)
  if (http) {
    // Strip trailing sentence punctuation when grabbed from prose.
    const candidate = http[0].replace(/[),.;!?]+$/, '')
    try {
      const parsed = new URL(candidate)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href
    } catch {
      return null
    }
  }
  return null
}

/** Converts the extension's proxyChoice setting into BridgeAddRequest fields. */
export function proxyFieldsOf(proxyChoice: string): {
  proxyMode: BridgeProxyMode
  proxyProfileId?: string
} {
  if (proxyChoice === 'direct') return { proxyMode: 'direct' }
  if (proxyChoice === 'network' || !proxyChoice) return { proxyMode: 'network' }
  return { proxyMode: 'proxy', proxyProfileId: proxyChoice }
}
