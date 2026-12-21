import { is } from '@electron-toolkit/utils'
import { BrowserWindow, Menu, shell } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import icon from '../../../resources/icon-dark.png?asset'
import { testKnobs } from '../testKnobs'
import { refreshDebugDiagnostics, setDebugEventSink, writeDebugLog } from './service'

let debugWindow: BrowserWindow | null = null
let pollTimer: NodeJS.Timeout | null = null

/** The URL the debug window is loaded from, and the only URL its IPC sender may claim to be. */
export function debugRendererUrl(): string {
  const base = process.env['ELECTRON_RENDERER_URL']
  if (is.dev && base) return `${base.replace(/\/+$/, '')}/debug.html`
  return pathToFileURL(join(__dirname, '../renderer/debug.html')).href
}

/** The live debug window, if one is open. */
export function getDebugWindow(): BrowserWindow | null {
  return debugWindow && !debugWindow.isDestroyed() ? debugWindow : null
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

/** Opens the Advanced Debug window, or brings the existing one forward. Closing it is harmless:
 * it is an ordinary secondary window and never owns app lifetime. */
export function openDebugWindow(): BrowserWindow {
  const existing = getDebugWindow()
  if (existing) {
    if (existing.isMinimized()) existing.restore()
    if (!testKnobs.hideWindow) {
      existing.show()
      existing.focus()
    }
    return existing
  }

  const win = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    title: 'Plexo Advanced Debug',
    backgroundColor: '#131518',
    icon,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#15181c',
      symbolColor: '#eae7e2',
      height: 44
    },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      backgroundThrottling: !testKnobs.hideWindow
    }
  })
  debugWindow = win

  win.webContents.on('preload-error', (_event, _path, error) => {
    writeDebugLog({
      level: 'error',
      scope: 'debug',
      message: 'Debug window preload failed',
      data: { error }
    })
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    writeDebugLog({
      level: 'error',
      scope: 'debug',
      message: `Debug window renderer gone: ${details.reason}`,
      data: details
    })
  })

  win.on('ready-to-show', () => {
    if (!testKnobs.hideWindow) win.show()
  })

  win.on('closed', () => {
    stopPolling()
    setDebugEventSink(null)
    if (debugWindow === win) debugWindow = null
    writeDebugLog({ level: 'info', scope: 'debug', message: 'Debug window closed' })
  })

  win.webContents.setWindowOpenHandler((details) => {
    if (/^https?:/i.test(details.url)) void shell.openExternal(details.url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== debugRendererUrl()) event.preventDefault()
  })
  win.webContents.on('context-menu', (_event, { isEditable, selectionText, editFlags }) => {
    const template: Electron.MenuItemConstructorOptions[] = isEditable
      ? [
          { role: 'cut', enabled: editFlags.canCut },
          { role: 'copy', enabled: editFlags.canCopy },
          { role: 'paste', enabled: editFlags.canPaste },
          { type: 'separator' },
          { role: 'selectAll', enabled: editFlags.canSelectAll }
        ]
      : selectionText.trim()
        ? [{ role: 'copy' }]
        : []
    if (template.length) Menu.buildFromTemplate(template).popup()
  })

  setDebugEventSink(win.webContents)
  // While the window is open, refresh the overview on a light cadence. listDownloads() is the
  // heaviest call here; this only runs for the lifetime of the debug window.
  pollTimer = setInterval(() => {
    void refreshDebugDiagnostics()
  }, 1500)

  writeDebugLog({ level: 'info', scope: 'debug', message: 'Debug window opened' })

  const reportLoadFailure = (error: unknown): void => {
    writeDebugLog({
      level: 'error',
      scope: 'debug',
      message: 'Failed to load the debug window renderer',
      data: { error }
    })
  }
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(debugRendererUrl()).catch(reportLoadFailure)
  } else {
    void win.loadFile(join(__dirname, '../renderer/debug.html')).catch(reportLoadFailure)
  }
  return win
}
