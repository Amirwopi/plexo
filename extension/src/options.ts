import { api } from './api'
import type { BridgeProxySummary } from '../../src/shared/browserBridge'
import { probePlexo } from './plexo'
import { loadSettings, normalizeExtension, saveSettings, siteOf } from './settings'

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

let cachedProfiles: BridgeProxySummary[] = []

function renderProxySelect(selected: string): void {
  const select = element<HTMLSelectElement>('proxy-select')
  const options: HTMLOptionElement[] = []
  const addOpt = (value: string, label: string): void => {
    const opt = document.createElement('option')
    opt.value = value
    opt.textContent = label
    options.push(opt)
  }
  addOpt('network', 'Per-network settings')
  addOpt('direct', 'Direct (no proxy)')
  for (const profile of cachedProfiles) {
    const endpoint = `${profile.type.toUpperCase()} · ${profile.host}:${profile.port}`
    addOpt(profile.id, profile.name ? `${profile.name} (${endpoint})` : endpoint)
  }
  // Keep an offline saved id selectable until the app reconnects so we don't overwrite the user's pick.
  if (
    selected !== 'network' &&
    selected !== 'direct' &&
    !cachedProfiles.some((profile) => profile.id === selected)
  ) {
    addOpt(selected, `Saved profile (${selected.slice(0, 8)}…)`)
  }
  select.replaceChildren(...options)
  select.value = selected
}

async function render(): Promise<void> {
  const settings = await loadSettings()
  element<HTMLInputElement>('capture').checked = settings.capture
  element<HTMLInputElement>('skip-small').checked = settings.skipSmall
  const minimum = element<HTMLInputElement>('min-mb')
  minimum.value = String(settings.minMegabytes)
  minimum.disabled = !settings.skipSmall

  renderProxySelect(settings.proxyChoice)

  const exts = element('exts')
  exts.hidden = settings.ignoredExtensions.length === 0
  exts.replaceChildren(
    ...settings.ignoredExtensions.map((ext) => {
      const chip = document.createElement('span')
      chip.className = 'chip'
      const text = document.createElement('span')
      text.textContent = `.${ext}`
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `Remove .${ext}`)
      remove.addEventListener('click', () => {
        void saveSettings({
          ignoredExtensions: settings.ignoredExtensions.filter((other) => other !== ext)
        })
      })
      chip.append(text, remove)
      return chip
    })
  )

  const list = element('sites')
  list.replaceChildren(
    ...settings.sites.map((site) => {
      const item = document.createElement('li')
      const name = document.createElement('span')
      name.textContent = site
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'ghost'
      remove.textContent = 'Remove'
      remove.setAttribute('aria-label', `Remove ${site}`)
      remove.addEventListener('click', () => {
        void saveSettings({ sites: settings.sites.filter((other) => other !== site) })
      })
      item.append(name, remove)
      return item
    })
  )
  element('no-sites').hidden = settings.sites.length > 0
}

async function renderConnection(): Promise<void> {
  const info = await probePlexo()
  cachedProfiles = info.ping?.proxyProfiles ?? []
  const settings = await loadSettings()
  renderProxySelect(settings.proxyChoice)

  element('dot').className =
    `dot ${info.status === 'ok' ? 'ok' : info.status === 'update' ? 'warn' : ''}`
  element('connection').textContent =
    info.status === 'ok'
      ? `Connected to ${info.ping?.name ?? 'Plexo Ultra'} v${info.ping?.version ?? ''}`.trim()
      : info.status === 'update'
        ? 'Update Plexo Ultra to use this extension'
        : 'Plexo Ultra isn’t open'
  element('open-plexo').hidden = info.status !== 'closed'

  const details: string[] = []
  if (info.port !== null) details.push(`127.0.0.1:${info.port}`)
  if (info.ping?.downloads?.httpBackend) {
    details.push(info.ping.downloads.httpBackend === 'rust' ? 'Rust HTTP engine' : 'TS HTTP engine')
  }
  if (info.status === 'ok') {
    details.push(
      `${cachedProfiles.length} proxy ${cachedProfiles.length === 1 ? 'profile' : 'profiles'}`
    )
  }
  element('port').textContent = details.join(' · ')
}

element<HTMLInputElement>('capture').addEventListener('change', (event) => {
  void saveSettings({ capture: (event.target as HTMLInputElement).checked })
})
element<HTMLInputElement>('skip-small').addEventListener('change', (event) => {
  void saveSettings({ skipSmall: (event.target as HTMLInputElement).checked })
})
element<HTMLInputElement>('min-mb').addEventListener('change', (event) => {
  const megabytes = Math.round(Number((event.target as HTMLInputElement).value))
  if (megabytes >= 1) void saveSettings({ minMegabytes: megabytes })
  else void render()
})
element<HTMLSelectElement>('proxy-select').addEventListener('change', (event) => {
  void saveSettings({ proxyChoice: (event.target as HTMLSelectElement).value })
})

element<HTMLFormElement>('add-ext').addEventListener('submit', async (event) => {
  event.preventDefault()
  const input = element<HTMLInputElement>('ext-input')
  const parts = input.value
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    element('ext-error').hidden = true
    return
  }
  const normalized = parts.map(normalizeExtension)
  if (normalized.some((ext) => ext === null)) {
    element('ext-error').hidden = false
    return
  }
  element('ext-error').hidden = true
  const { ignoredExtensions } = await loadSettings()
  const merged = [...new Set([...ignoredExtensions, ...(normalized as string[])])]
  await saveSettings({ ignoredExtensions: merged })
  input.value = ''
})

element<HTMLFormElement>('add-site').addEventListener('submit', async (event) => {
  event.preventDefault()
  const input = element<HTMLInputElement>('site')
  const site = siteOf(input.value)
  element('site-error').hidden = site !== null || input.value.trim() === ''
  if (!site) return
  const { sites } = await loadSettings()
  if (!sites.includes(site)) await saveSettings({ sites: [...sites, site] })
  input.value = ''
})

element('refresh-connection').addEventListener('click', () => {
  void renderConnection()
})

element('open-plexo').addEventListener('click', () => {
  void api.runtime.sendMessage({ wakePlexo: true }).then(() => void renderConnection())
})

element('version').textContent = `Extension v${api.runtime.getManifest().version}`
api.storage.onChanged.addListener(() => void render())
void render()
void renderConnection()
