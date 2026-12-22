import { api } from './api'
import type { BridgeAddRequest } from '../../src/shared/browserBridge'
import {
  browserContext,
  confirm,
  formatSpeed,
  probePlexo,
  send,
  storeOf,
  wake,
  type ProbeInfo
} from './plexo'
import {
  excluded,
  excludedExtension,
  extractDirectUrl,
  loadSettings,
  proxyFieldsOf
} from './settings'

const MENU_LINK = 'plexo-ultra-download-link'
const MENU_MEDIA = 'plexo-ultra-download-media'
const MENU_IMAGE = 'plexo-ultra-download-image'
const MENU_SELECTION = 'plexo-ultra-download-selection'

// Plexo can't tell the extension it has quit, so the toolbar icon checks on a timer.
const CHECK_ALARM = 'check-plexo'

const openedAt = new Map<number, number>()

const ICON = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' }
// A greyed-out icon rather than a badge: the browser draws badges too small to notice.
const ICON_OFF = { 16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png' }

async function showState(probed?: ProbeInfo): Promise<void> {
  const settings = await loadSettings()
  const info = probed ?? (await probePlexo())
  const active = info.ping?.downloads?.activeCount ?? 0
  const speed = info.ping?.downloads?.totalSpeedBytesPerSec ?? 0

  let title = 'Plexo Ultra'
  if (!settings.capture) {
    title = 'Plexo Ultra: capture is off'
  } else if (info.status === 'closed') {
    title = 'Plexo Ultra isn’t open: downloads stay in the browser'
  } else if (info.status === 'update') {
    title = 'Update Plexo Ultra to use this extension'
  } else if (active > 0) {
    const speedPart = speed > 0 ? ` · ${formatSpeed(speed)}` : ''
    title = `Plexo Ultra — ${active} active${speedPart}`
  }

  await api.action.setIcon({ path: settings.capture && info.status === 'ok' ? ICON : ICON_OFF })
  await api.action.setTitle({ title })

  if (info.status === 'ok' && active > 0) {
    await api.action.setBadgeBackgroundColor({ color: '#1f8a70' }).catch(() => {})
    await api.action.setBadgeText({ text: active > 99 ? '99+' : String(active) }).catch(() => {})
  } else {
    await api.action.setBadgeText({ text: '' }).catch(() => {})
  }
}

/** True when Plexo Ultra took the download; otherwise the browser keeps it. */
async function capture(item: chrome.downloads.DownloadItem): Promise<boolean> {
  const settings = await loadSettings()
  const url = item.finalUrl || item.url
  // blob: and data: downloads exist only inside the browser.
  if (!settings.capture || !/^https?:/i.test(url)) return false
  if (excluded(settings.sites, [item.url, item.finalUrl, item.referrer])) return false
  const fileName = item.filename.split(/[\\/]/).pop() || undefined
  if (excludedExtension(settings.ignoredExtensions, fileName, url)) return false

  const request: BridgeAddRequest = {
    url,
    browser: await browserContext([item.url, item.finalUrl], storeOf(item), item.referrer),
    pageUrl: item.referrer || undefined,
    minBytes: settings.skipSmall ? settings.minMegabytes * 1024 * 1024 : undefined,
    fileName,
    ...proxyFieldsOf(settings.proxyChoice)
  }
  const handoff = await send(request)
  if (typeof handoff === 'string') {
    if (handoff === 'closed') await showState({ status: 'closed', port: null, ping: null })
    return false
  }
  // Plexo shows the download only once the browser's copy is gone. Firefox can't hold a download
  // while Plexo checks it, so a small one may have finished meanwhile: cancelling then does
  // nothing, and the browser keeps it rather than both ending up with it.
  await api.downloads.cancel(item.id).catch(() => {})
  const [after] = await api.downloads.search({ id: item.id }).catch(() => [])
  if (after?.state === 'complete') return false
  await api.downloads.erase({ id: item.id }).catch(() => {})
  const shown = await confirm(handoff)
  await closeEmptyTab([item.url, item.finalUrl])
  await showState(shown ? undefined : { status: 'closed', port: null, ping: null })
  return true
}

/** A link that opens a tab only to download leaves that tab empty once Plexo takes it. */
async function closeEmptyTab(urls: readonly (string | undefined)[]): Promise<void> {
  const recently = Date.now() - 30_000
  for (const tab of await api.tabs.query({})) {
    const shows = tab.pendingUrl ?? tab.url
    if (tab.id === undefined || shows === undefined || !urls.includes(shows)) continue
    if ((openedAt.get(tab.id) ?? 0) < recently) continue
    await api.tabs.remove(tab.id).catch(() => {})
  }
}

// In Chromium, answering later holds back the browser's own Save As dialog until Plexo has
// decided, so the user is never asked twice. Firefox has no such event.
const determining = api.downloads.onDeterminingFilename
if (determining) {
  determining.addListener((item, suggest) => {
    void capture(item).then((taken) => taken || suggest())
    return true
  })
} else {
  api.downloads.onCreated.addListener((item) => void capture(item))
}

/** Explicit user handoff (context menu or popup Quick Send): bypasses filters, wakes Plexo Ultra
 * if closed, and passes `manual: true` so even blocked links open in New Download. */
async function sendManualUrl(
  rawUrl: string,
  pageUrl?: string,
  tab?: chrome.tabs.Tab
): Promise<{ ok: boolean; error?: string }> {
  const url = extractDirectUrl(rawUrl)
  if (!url) return { ok: false, error: 'Enter a valid http(s) or magnet URL.' }
  const settings = await loadSettings()
  const request: BridgeAddRequest = /^magnet:/i.test(url)
    ? { url, manual: true }
    : {
        url,
        browser: await browserContext([url], tab && storeOf(tab), pageUrl),
        pageUrl: pageUrl && /^https?:/i.test(pageUrl) ? pageUrl : undefined,
        manual: true,
        ...proxyFieldsOf(settings.proxyChoice)
      }
  let sent = await send(request)
  if (sent === 'closed' && (await wake())) sent = await send(request)
  if (sent === 'closed') {
    await showState({ status: 'closed', port: null, ping: null })
    return { ok: false, error: 'Could not reach Plexo Ultra. Open the app and try again.' }
  }
  if (sent === 'kept') {
    return { ok: false, error: 'Plexo Ultra could not accept this URL.' }
  }
  const shown = await confirm(sent)
  await showState()
  return shown ? { ok: true } : { ok: false, error: 'Handoff timed out before confirmation.' }
}

async function handleContextMenuClick(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab
): Promise<void> {
  if (info.menuItemId === MENU_LINK && info.linkUrl) {
    await sendManualUrl(info.linkUrl, info.pageUrl, tab)
  } else if ((info.menuItemId === MENU_MEDIA || info.menuItemId === MENU_IMAGE) && info.srcUrl) {
    await sendManualUrl(info.srcUrl, info.pageUrl, tab)
  } else if (info.menuItemId === MENU_SELECTION && info.selectionText) {
    await sendManualUrl(info.selectionText, info.pageUrl, tab)
  }
}

// Run on install and on every browser start: menus and alarms don't always survive a restart.
function setUp(): void {
  createMenus()
  void api.alarms.create(CHECK_ALARM, { periodInMinutes: 0.5 })
  void showState()
}

function createMenus(): void {
  void api.contextMenus.removeAll().then(() => {
    api.contextMenus.create({
      id: MENU_LINK,
      title: 'Download link with Plexo Ultra',
      contexts: ['link']
    })
    api.contextMenus.create({
      id: MENU_MEDIA,
      title: 'Download media with Plexo Ultra',
      contexts: ['video', 'audio']
    })
    api.contextMenus.create({
      id: MENU_IMAGE,
      title: 'Download image with Plexo Ultra',
      contexts: ['image']
    })
    api.contextMenus.create({
      id: MENU_SELECTION,
      title: 'Send URL to Plexo Ultra',
      contexts: ['selection']
    })
  })
}

api.runtime.onInstalled.addListener(setUp)
api.runtime.onStartup.addListener(setUp)
api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECK_ALARM) void showState()
})
api.contextMenus.onClicked.addListener((info, tab) => {
  void handleContextMenuClick(info, tab)
})
api.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined) openedAt.set(tab.id, Date.now())
})
api.storage.onChanged.addListener(() => void showState())

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const payload = message as {
    wakePlexo?: boolean
    checkPlexo?: boolean
    quickSend?: { url: string; pageUrl?: string }
  }
  if (payload.checkPlexo) {
    void showState()
    return false
  }
  if (payload.wakePlexo) {
    void wake().then(async (woke) => {
      await showState(woke ? undefined : { status: 'closed', port: null, ping: null })
      sendResponse({ ok: woke })
    })
    return true
  }
  if (payload.quickSend) {
    void api.tabs
      .query({ active: true, currentWindow: true })
      .then(([activeTab]) =>
        sendManualUrl(
          payload.quickSend!.url,
          payload.quickSend!.pageUrl ?? activeTab?.url,
          activeTab
        )
      )
      .then((result) => sendResponse(result))
    return true
  }
  return false
})
