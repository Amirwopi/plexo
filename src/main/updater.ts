import { join } from 'node:path'
import { reportFailure } from './reporting'
import { app, dialog, type BrowserWindow } from 'electron'
import { autoUpdater } from 'electron-updater'
import { IpcChannels } from '../shared/ipc-channels'
import type { UpdateState } from '../shared/types'
import { saveSettings } from './settings'
import { cleanupStalePendingUpdates } from './updaterCleanup'

const CHECK_EVERY_MS = 4 * 60 * 60_000

let state: UpdateState = { status: 'idle', autoUpdate: true }
let getWindow: () => BrowserWindow | null = () => null
/** A check the user asked for answers even when there's nothing new. */
let asked = false

export function updateState(): UpdateState {
  return state
}

function set(patch: Partial<UpdateState>): void {
  state = { ...state, ...patch }
  getWindow()?.webContents.send(IpcChannels.updateStateChanged, state)
}

function answer(message: string, detail?: string): void {
  if (!asked) return
  asked = false
  void dialog.showMessageBox({ message, detail })
}

function check(byUser = false): void {
  const { status } = state
  // A failed install isn't retried on a timer; the user can request another check.
  if (status === 'checking' || status === 'downloading' || status === 'ready') return
  if (status === 'error' && !byUser) return
  asked = byUser
  // A failure is reported by the 'error' event too. Unpackaged (dev, e2e), this does nothing.
  autoUpdater.checkForUpdates().catch(() => {})
}

function download(): void {
  set({ status: 'downloading', percent: 0 })
  autoUpdater.downloadUpdate().catch(() => {})
}

export function setAutoUpdate(on: boolean): void {
  autoUpdater.autoDownload = on
  set({ autoUpdate: on })
  saveSettings({ autoUpdate: on }).catch((error) => {
    reportFailure('preferences', error)
    console.error('[plexo] failed to save the automatic updates setting', error)
  })
  if (on && state.status === 'available') download()
}

export function checkForUpdates(): void {
  check(true)
}

export function downloadUpdate(): void {
  if (state.status === 'available') download()
}

export function restartToUpdate(): void {
  // Silent, and opened again after: the installer's own pages were all answered the first time.
  if (state.status === 'ready') autoUpdater.quitAndInstall(true, true)
}

/** Checks GitHub Releases now and every few hours (see electron-builder.yml's publish), for the
 * release GitHub marks Latest. A downloaded update installs on restart, or on the next quit if
 * there isn't one. */
export function startUpdater(window: () => BrowserWindow | null, autoUpdate: boolean): void {
  getWindow = window
  state = { ...state, autoUpdate }
  autoUpdater.autoDownload = autoUpdate
  // On by default for an rc build, and then it only ever looks for newer rc tags: 1.0.0 would
  // never reach it. Off, every build follows Latest, whatever its version. A release marked
  // pre-release on GitHub is never Latest, so it reaches nobody.
  autoUpdater.allowPrerelease = false

  autoUpdater.on('checking-for-update', () => set({ status: 'checking' }))
  autoUpdater.on('update-not-available', () => {
    set({ status: 'idle', version: undefined })
    answer('You’re up to date', `Plexo ${app.getVersion()} is the newest version.`)
  })
  autoUpdater.on('update-available', ({ version }) => {
    asked = false
    set({ status: autoUpdater.autoDownload ? 'downloading' : 'available', version, percent: 0 })
  })
  autoUpdater.on('download-progress', ({ percent }) => {
    const whole = Math.floor(percent)
    if (whole !== state.percent) set({ status: 'downloading', percent: whole })
  })
  autoUpdater.on('update-downloaded', ({ version }) => set({ status: 'ready', version }))
  autoUpdater.on('error', (error) => {
    reportFailure('updater', error)
    console.error('[plexo] update failed', error)
    // Before an update is found (offline, GitHub down) there's nothing to show. After, the
    // website still has it.
    set({ status: state.version ? 'error' : 'idle' })
    answer('Couldn’t check for updates', 'Check your connection and try again.')
  })

  if (app.isPackaged && process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const pendingDir = join(process.env.LOCALAPPDATA, 'plexo-updater', 'pending')
    void cleanupStalePendingUpdates(pendingDir, app.getVersion()).catch(() => {})
  }

  check()
  setInterval(check, CHECK_EVERY_MS)
}
