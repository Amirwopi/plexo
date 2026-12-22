import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseVersion(raw: string): ParsedVersion | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0]
  const [core, pre] = cleaned.split('-', 2)
  const parts = core.split('.')
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return null
  return {
    major: Number(parts[0]),
    minor: Number(parts[1]),
    patch: Number(parts[2]),
    prerelease: pre ? pre.split('.').filter(Boolean) : []
  }
}

/** Returns <0 if a < b, 0 if equal, >0 if a > b; returns null when either version cannot be parsed. */
export function compareVersions(a: string, b: string): number | null {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return null
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key]
  }
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const ai = aPre[i]
    const bi = bPre[i]
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi)
      if (diff !== 0) return diff
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1
    }
  }
  return 0
}

const PENDING_INSTALLER = /^plexo-(.+)-setup\.exe(?:\.blockmap)?$/i

/**
 * Removes cached NSIS installer files left behind in electron-updater's `pending/` directory
 * once the running app has already reached or passed that version (#327). Never removes a
 * newer pending installer waiting to be applied on next quit.
 */
export async function cleanupStalePendingUpdates(
  pendingDir: string,
  currentVersion: string
): Promise<string[]> {
  let entries: string[]
  try {
    entries = await readdir(pendingDir)
  } catch {
    return []
  }
  const removed: string[] = []
  for (const name of entries) {
    const match = PENDING_INSTALLER.exec(name)
    if (!match) continue
    const cmp = compareVersions(match[1], currentVersion)
    if (cmp === null || cmp > 0) continue
    try {
      await rm(join(pendingDir, name), { force: true })
      removed.push(name)
    } catch {
      // Best-effort cleanup; ignore locked or unreadable files.
    }
  }
  if (removed.length > 0 && entries.includes('update-info.json')) {
    try {
      const infoPath = join(pendingDir, 'update-info.json')
      const parsed = JSON.parse(await readFile(infoPath, 'utf-8')) as { fileName?: unknown }
      if (typeof parsed.fileName === 'string' && removed.includes(parsed.fileName)) {
        await rm(infoPath, { force: true })
        removed.push('update-info.json')
      }
    } catch {
      // Ignore corrupt or missing metadata.
    }
  }
  return removed
}
