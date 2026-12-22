import { api } from './api'
import type { BridgeProxySummary } from '../../src/shared/browserBridge'
import { formatSpeed, probePlexo } from './plexo'
import { excluded, extractDirectUrl, loadSettings, saveSettings } from './settings'

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T
const ALL_SITES = { origins: ['<all_urls>'] }

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true })
  return tab
}

async function activeHost(): Promise<string | null> {
  const tab = await activeTab()
  return tab?.url && /^https?:/i.test(tab.url) ? new URL(tab.url).hostname : null
}

function populateProxySelect(
  select: HTMLSelectElement,
  profiles: readonly BridgeProxySummary[],
  selected: string
): void {
  const options: HTMLOptionElement[] = []
  const addOpt = (value: string, label: string): void => {
    const opt = document.createElement('option')
    opt.value = value
    opt.textContent = label
    options.push(opt)
  }
  addOpt('network', 'Per-network settings')
  addOpt('direct', 'Direct (no proxy)')
  for (const profile of profiles) {
    const endpoint = `${profile.type.toUpperCase()} · ${profile.host}:${profile.port}`
    const label = profile.name ? `${profile.name} (${endpoint})` : endpoint
    addOpt(profile.id, label)
  }
  select.replaceChildren(...options)
  const valid =
    selected === 'network' ||
    selected === 'direct' ||
    profiles.some((profile) => profile.id === selected)
  select.value = valid ? selected : 'network'
}

async function render(): Promise<void> {
  const [settings, host, info, access] = await Promise.all([
    loadSettings(),
    activeHost(),
    probePlexo(),
    // Firefox lets the user withhold site access, which reading a site's cookies needs.
    api.permissions.contains(ALL_SITES)
  ])
  const [tone, text] =
    info.status === 'closed'
      ? ['', 'Not open']
      : info.status === 'update'
        ? ['warn', 'Update app']
        : settings.capture
          ? ['ok', 'Connected']
          : ['', 'Capture off']
  element('status-dot').className = `dot ${tone}`
  element('status-text').textContent = text
  element('app-ver').textContent = info.ping?.version ? `v${info.ping.version}` : ''
  element('access').hidden = access
  element('closed').hidden = info.status !== 'closed'

  const downloads = info.ping?.downloads
  const liveBar = element('live-bar')
  if (info.status === 'ok' && downloads) {
    liveBar.hidden = false
    const pill = element('live-pill')
    if (downloads.activeCount > 0) {
      const speedText =
        downloads.totalSpeedBytesPerSec > 0
          ? ` · ${formatSpeed(downloads.totalSpeedBytesPerSec)}`
          : ''
      pill.textContent = `${downloads.activeCount} active${speedText}`
    } else {
      pill.textContent = 'Idle'
    }
    element('live-engine').textContent =
      downloads.httpBackend === 'rust' ? 'Rust engine' : 'TS engine'
  } else {
    liveBar.hidden = true
  }

  const profiles = info.ping?.proxyProfiles ?? []
  const proxyRow = element('proxy-row')
  if (info.status === 'ok') {
    proxyRow.hidden = false
    const select = element<HTMLSelectElement>('proxy-select')
    populateProxySelect(select, profiles, settings.proxyChoice)
    element('proxy-hint').textContent =
      select.value === 'direct'
        ? 'bypass proxies'
        : select.value === 'network'
          ? 'app network defaults'
          : 'probe & download via profile'
  } else {
    proxyRow.hidden = true
  }

  element<HTMLInputElement>('capture').checked = settings.capture
  element('capture-hint').textContent = settings.capture
    ? 'Downloads open in Plexo Ultra instead of the browser.'
    : 'Downloads stay in the browser.'

  element('site-row').hidden = host === null
  if (host) {
    const on = !excluded(settings.sites, [`https://${host}/`])
    const site = element<HTMLInputElement>('site')
    site.checked = on && settings.capture
    site.disabled = !settings.capture
    element('site-host').textContent = host
    element('site-hint').textContent = !settings.capture
      ? 'Capture is off everywhere.'
      : on
        ? 'Downloads from this site go to Plexo Ultra.'
        : 'Downloads from this site stay in the browser.'
  }
}

element<HTMLInputElement>('capture').addEventListener('change', (event) => {
  void saveSettings({ capture: (event.target as HTMLInputElement).checked })
})

element<HTMLSelectElement>('proxy-select').addEventListener('change', (event) => {
  void saveSettings({ proxyChoice: (event.target as HTMLSelectElement).value })
})

element<HTMLInputElement>('site').addEventListener('change', async (event) => {
  const host = await activeHost()
  if (!host) return
  const { sites } = await loadSettings()
  // A parent domain's rule covers this site too, so turning it back on drops that as well.
  const covering = (site: string): boolean => host === site || host.endsWith(`.${site}`)
  await saveSettings({
    sites: (event.target as HTMLInputElement).checked
      ? sites.filter((site) => !covering(site))
      : [...sites, host]
  })
})

element<HTMLFormElement>('quick-send').addEventListener('submit', async (event) => {
  event.preventDefault()
  const input = element<HTMLInputElement>('quick-url')
  const submit = element<HTMLButtonElement>('quick-submit')
  const feedback = element('quick-feedback')
  const parsed = extractDirectUrl(input.value)
  if (!parsed) {
    feedback.textContent = 'Enter a valid http(s) or magnet URL.'
    feedback.className = 'err'
    feedback.hidden = false
    return
  }
  submit.disabled = true
  feedback.textContent = 'Sending to Plexo Ultra…'
  feedback.className = 'muted'
  feedback.hidden = false
  try {
    const tab = await activeTab()
    const result = (await api.runtime.sendMessage({
      quickSend: { url: parsed, pageUrl: tab?.url }
    })) as { ok?: boolean; error?: string } | undefined
    if (result?.ok) {
      input.value = ''
      feedback.textContent = 'Sent to Plexo Ultra.'
      feedback.className = 'ok'
    } else {
      feedback.textContent = result?.error ?? 'Could not reach Plexo Ultra.'
      feedback.className = 'err'
    }
  } catch {
    feedback.textContent = 'Could not reach Plexo Ultra.'
    feedback.className = 'err'
  } finally {
    submit.disabled = false
    void render()
  }
})

element('grant').addEventListener('click', () => {
  void api.permissions.request(ALL_SITES).then(render)
})
element('open-plexo').addEventListener('click', () => {
  void api.runtime.sendMessage({ wakePlexo: true }).then(() => render())
})
element('options').addEventListener('click', () => void api.runtime.openOptionsPage())

api.storage.onChanged.addListener(() => void render())
void render()
// So the toolbar icon agrees with the popup now, not at its next check.
void api.runtime.sendMessage({ checkPlexo: true }).catch(() => {})
