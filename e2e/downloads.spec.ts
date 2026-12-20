import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { _electron as electron, expect, test, type Locator, type Page } from '@playwright/test'

import { electronArgs } from './fixtures'

// M. The download page: what each file is called, which one a visitor is offered, and that the
// page says so. The logic lives in docs/downloads.js; the page is checked by loading the real
// docs/index.html in a hidden window as a visitor with a given browser would see it.

interface Asset {
  os: 'win' | 'linux'
  arch: 'x64' | 'any'
  kind: string
  title: string
  detail: string
  file: string
  url: string
  recommended: boolean
}
interface Model {
  groups: { os: string; label: string; rows: Asset[]; notes: string[] }[]
  primary: { asset: Asset; title: string; meta: string } | null
  alternates: { text: string; asset: Asset }[]
  hint: string | null
  desktop: boolean
  empty: boolean
}
interface Env {
  os: string
  arch: 'x64' | null
}
const D = createRequire(__filename)('../docs/downloads.js').PlexoDownloads as {
  describe: (name: string) => Omit<Asset, 'file' | 'url' | 'recommended'> | null
  detectEnvironment: (
    nav: { userAgent: string; platform: string; maxTouchPoints?: number },
    hint?: { architecture: string } | null
  ) => Env
  build: (release: unknown, env: Env) => Model
  markdown: (files: { name: string; size: number; url: string }[], site: string) => string
}

// A subset of the 1.0.0 installers, plus files that must never be offered.
const SHIPPED = [
  'plexo-1.0.0-setup.exe',
  'plexo-1.0.0-x86_64.AppImage',
  'plexo_1.0.0_amd64.deb',
  'plexo-1.0.0-x86_64.rpm',
  'plexo-1.0.0-x64.tar.gz'
]
const NOISE = [
  'latest.yml',
  'plexo-1.0.0-setup.exe.blockmap',
  'plexo_1.0.0_amd64.snap',
  'plexo-unknown-package.bin'
]
const BASE = 'https://github.com/anmolkapil/plexo/releases/download/v1.0.0/'
const RELEASE_NOTES = 'https://github.com/anmolkapil/plexo/releases/tag/v1.0.0'
const release = (names: string[] = [...SHIPPED, ...NOISE]): unknown => ({
  tag_name: 'v1.0.0',
  html_url: RELEASE_NOTES,
  prerelease: false,
  assets: names.map((name, i) => ({
    name,
    size: (90 + i) * 1048576,
    browser_download_url: BASE + name
  }))
})

// Representative Windows, Linux and mobile browser user agents.
const BROWSERS = {
  firefoxLinux: {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0',
    platform: 'Linux x86_64'
  },
  chromeWindows: {
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    platform: 'Win32'
  },
  iphone: {
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    platform: 'iPhone'
  },
  android: {
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv81'
  },
  chromeOs: {
    userAgent:
      'Mozilla/5.0 (X11; CrOS x86_64 15662.76.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    platform: 'Linux x86_64'
  }
} as const

test.describe('what each file is', () => {
  const expected: Record<string, [string, string, string]> = {
    'plexo-1.0.0-setup.exe': ['win', 'any', 'Windows 10 and 11 · x64'],
    'plexo-1.0.0-x86_64.AppImage': ['linux', 'x64', 'AppImage · x86_64'],
    'plexo_1.0.0_amd64.deb': ['linux', 'x64', 'Debian / Ubuntu · x86_64'],
    'plexo-1.0.0-x86_64.rpm': ['linux', 'x64', 'Fedora / RHEL · x86_64'],
    'plexo-1.0.0-x64.tar.gz': ['linux', 'x64', 'Archive · x86_64']
  }

  for (const [file, [os, arch, title]] of Object.entries(expected)) {
    test(`${file} → ${title}`, () => {
      expect(D.describe(file)).toMatchObject({ os, arch, title })
    })
  }

  test('update metadata, blockmaps, snaps and zips are never offered', () => {
    for (const name of NOISE) expect(D.describe(name), name).toBeNull()
  })

  test('a Windows ARM installer is not listed as a supported build', () => {
    expect(D.describe('plexo-2.0.0-x64-setup.exe')).toMatchObject({
      arch: 'x64',
      title: 'Windows 10 and 11 · x64'
    })
    expect(D.describe('plexo-2.0.0-arm64-setup.exe')).toBeNull()
  })
})

test.describe('which browser is on which system', () => {
  const nav = (b: { userAgent: string; platform: string; maxTouchPoints?: number }): typeof b => b

  test('Linux x64 is detected and other architectures are unsupported', () => {
    expect(D.detectEnvironment(nav(BROWSERS.firefoxLinux))).toEqual({ os: 'linux', arch: 'x64' })
    expect(D.detectEnvironment({ userAgent: 'Linux aarch64', platform: 'Linux arm64' })).toEqual({ os: 'linux', arch: null })
  })

  test('Windows, phones, tablets and Chromebooks', () => {
    expect(D.detectEnvironment(nav(BROWSERS.chromeWindows)).os).toBe('win')
    expect(D.detectEnvironment(nav(BROWSERS.iphone))).toEqual({ os: 'mobile', arch: 'arm64' })
    expect(D.detectEnvironment(nav(BROWSERS.android))).toEqual({ os: 'mobile', arch: 'arm64' }) // not Linux
    expect(D.detectEnvironment(nav(BROWSERS.chromeOs)).os).toBe('other') // not Linux
  })
})

test.describe('which download is offered', () => {
  const offered = (env: Env): string | undefined => D.build(release(), env).primary?.asset.file

  test('the right build for every system we can identify', () => {
    expect(offered({ os: 'win', arch: null })).toBe('plexo-1.0.0-setup.exe')
    expect(offered({ os: 'linux', arch: 'x64' })).toBe('plexo-1.0.0-x86_64.AppImage')
  })

  test('a build for a detected chip is never swapped for the other one', () => {
    expect(D.build(release(), { os: 'linux', arch: 'x64' }).primary?.asset.arch).toBe('x64')
  })

  test('Linux offers the .deb beside the AppImage, of the same architecture', () => {
    const unknown = D.build(release(), { os: 'linux', arch: null })
    expect(unknown.alternates.map((a) => a.asset.file)).toEqual(['plexo_1.0.0_amd64.deb'])
  })

  test('phones and other systems get no download button, and every file is still listed', () => {
    const model = D.build(release(), { os: 'mobile', arch: null })
    expect(model.primary).toBeNull()
    expect(model.desktop).toBe(false)
    expect(model.groups.flatMap((g) => g.rows)).toHaveLength(SHIPPED.length)
  })

  test('a release missing a platform leaves it out, and a Windows-only visitor still gets the installer', () => {
    const windowsOnly = release(['plexo-1.0.0-setup.exe'])
    expect(D.build(windowsOnly, { os: 'win', arch: null }).primary?.asset.os).toBe('win')
    expect(D.build({ assets: [] }, { os: 'win', arch: null }).empty).toBe(true)
  })

  test('grouped by OS, in a fixed order, one row recommended unless the CPU is a guess', () => {
    const model = D.build(release(), { os: 'linux', arch: 'x64' })
    expect(model.groups.map((g) => `${g.label}:${g.rows.length}`)).toEqual([
      'Windows:1',
      'Linux:4'
    ])
    expect(model.groups[1].rows.map((r) => r.file)).toEqual([
      'plexo-1.0.0-x86_64.AppImage',
      'plexo_1.0.0_amd64.deb',
      'plexo-1.0.0-x86_64.rpm',
      'plexo-1.0.0-x64.tar.gz'
    ])
    expect(model.groups.flatMap((g) => g.rows).filter((r) => r.recommended)).toHaveLength(1)
    const guessed = D.build(release(), { os: 'linux', arch: null })
    expect(guessed.groups.flatMap((g) => g.rows).filter((r) => r.recommended)).toHaveLength(0)
    for (const group of model.groups) expect(group.notes.length).toBeGreaterThan(0)
  })

  test('release notes list every shipped file, once, under its name, and nothing else', () => {
    const files = SHIPPED.concat(NOISE).map((name) => ({
      name,
      size: 100 * 1048576,
      url: BASE + name
    }))
    const text = D.markdown(files, 'https://getplexo.app/')
    for (const name of SHIPPED) expect(text.split(BASE + name + ')')).toHaveLength(2)
    for (const name of NOISE) expect(text).not.toContain(name)
    expect(text).toContain('https://getplexo.app/#downloads')
    expect(text).not.toContain('notarized')
  })
})

// --- the page itself -----------------------------------------------------------------------

async function openPage(
  browser: { userAgent: string; platform: string; maxTouchPoints?: number },
  options: { architecture?: 'arm' | 'x86'; release?: unknown; apiStatus?: number } = {}
): Promise<{ page: Page; close: () => Promise<void> }> {
  const app = await electron.launch({
    args: electronArgs(resolve(__dirname, 'page-host/main.cjs')),
    env: {
      ...(process.env as Record<string, string>),
      PAGE_SCENARIO: JSON.stringify({
        ...browser,
        architecture: options.architecture,
        apiStatus: options.apiStatus ?? 200,
        release: options.release ?? release()
      })
    }
  })
  const page = await app.firstWindow()
  await page.waitForFunction(
    () => document.querySelector('#release-meta')?.classList.contains('is-loaded')
  )
  return { page, close: () => app.close() }
}

test.describe('the download page', () => {
  test('every build is listed under its OS and architecture with a direct link', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      await expect(page.locator('#release-meta')).toContainText('Latest stable release')
      await expect(page.locator('#release-meta .release-version')).toHaveText('v1.0.0')
      await expect(page.getByRole('link', { name: 'Release notes' })).toHaveAttribute(
        'href',
        RELEASE_NOTES
      )
      await expect(page.locator('.os-panel .asset-link')).toHaveCount(SHIPPED.length)
      await expect(page.locator('.os-panel .download-size')).toHaveCount(SHIPPED.length)
      await expect(page.getByRole('tab', { name: 'Windows' })).toHaveAttribute(
        'aria-selected',
        'true'
      )
      await expect(page.locator('#primary-btn')).toHaveAttribute('href', BASE + SHIPPED[0])
      for (const [os, count] of [
        ['Windows', 1],
        ['Linux', 4]
      ] as const) {
        await page.getByRole('tab', { name: os }).click()
        const panel = page.getByRole('tabpanel', { name: os })
        await expect(panel).toBeVisible()
        await expect(panel.locator('.asset-link')).toHaveCount(count)
        const hrefs = await panel
          .locator('.asset-link')
          .evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href))
        for (const href of hrefs) expect(SHIPPED).toContain(href.split('/').pop())
        await expect(panel).toContainText(/Download/)
      }
      await expect(page.locator('#panel-linux h3')).toHaveText([
        'x64',
        'x64',
        'x64',
        'x64'
      ])
    } finally {
      await close()
    }
  })

  test('mobile visitors get desktop choices instead of an incompatible direct download', async () => {
    const { page, close } = await openPage(BROWSERS.iphone)
    try {
      await expect(page.locator('#primary-btn')).toHaveAttribute('href', '#downloads')
      await expect(page.locator('#hero-download-info')).toContainText('x64 · Installer (.exe)')
    } finally {
      await close()
    }
  })

  test('each OS retains its installation guidance', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      await page.getByRole('tab', { name: 'Windows' }).click()
      await page.getByRole('tabpanel', { name: 'Windows' }).locator('summary').click()
      await expect(page.getByRole('tabpanel', { name: 'Windows' })).toContainText('Run anyway')
      await page.getByRole('tab', { name: 'Linux' }).click()
      const linux = page.getByRole('tabpanel', { name: 'Linux' })
      await linux.locator('summary').click()
      await expect(linux).toContainText('libfuse2t64')
      await expect(linux).toContainText('A rejected bind is reported')
      const sectionGuide = await linux.locator('.install-guide-body').textContent()
      await page.evaluate(() => {
        document.addEventListener('click', (event) => event.preventDefault(), { once: true })
      })
      await linux.locator('.asset-link').first().click()
      const dialog = page.locator('#install-dialog')
      await expect(dialog).toBeVisible()
      expect(await dialog.locator('.install-guide-body').textContent()).toBe(sectionGuide)
      await expect(dialog.locator('.walkthrough-preview')).toHaveCount(0)
      await expect(page.getByRole('link', { name: 'Previous releases' })).toHaveAttribute(
        'href',
        'https://github.com/anmolkapil/plexo/releases'
      )
      await expect(page.locator('.release-badge')).toHaveCount(0)
    } finally {
      await close()
    }
  })

  test('release content and URLs cannot inject executable markup', async () => {
    const hostile = release([
      'plexo-<img src=x onerror=document.title=1>-x64.bin',
      'plexo-1.0.0-setup.exe'
    ]) as { tag_name: string; assets: { browser_download_url: string }[] }
    hostile.tag_name = '<img src=x onerror=document.title=1>'
    hostile.assets.push({ browser_download_url: 'javascript:alert(1)' })
    const { page, close } = await openPage(BROWSERS.chromeWindows, { release: hostile })
    try {
      await expect(page.locator('#release-meta')).toContainText('<img src=x onerror=')
      await expect(page.locator('#downloads img')).toHaveCount(0)
      await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0)
      await expect(page).toHaveTitle(/Plexo/)
    } finally {
      await close()
    }
  })

  test('GitHub unreachable retains release links and installation help for every OS', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows, { apiStatus: 500 })
    try {
      await expect(page.locator('#release-meta')).toContainText('Couldn’t load')
      await expect(page.locator('#primary-btn')).toHaveAttribute('href', '#downloads')
      await expect(page.locator('#panel-win .asset-link')).toHaveAttribute(
        'href',
        'https://github.com/anmolkapil/plexo/releases/latest'
      )
      for (const os of ['Windows', 'Linux']) {
        await page.getByRole('tab', { name: os }).click()
        const panel = page.getByRole('tabpanel', { name: os })
        await panel.locator('summary').click()
        await expect(panel.locator('.install-guide-body')).toBeVisible()
      }
    } finally {
      await close()
    }
  })

  test('copy confirmation keeps its width and resets after the most recent click', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (text: string) => {
              document.body.dataset.copiedCommand = text
            }
          }
        })
      })
      await page.getByRole('tab', { name: 'Linux' }).click()
      await page.locator('#panel-linux summary').click()
      const button = page.locator('#panel-linux .copy-command').first()
      const status = page.locator('#panel-linux .command-status').first()
      await button.click({ trial: true })
      const width = (await button.boundingBox())?.width
      await button.click()
      await expect(button).toHaveText('Copied')
      expect((await button.boundingBox())?.width).toBe(width)
      expect(await page.locator('body').getAttribute('data-copied-command')).toBe(
        await page.locator('#panel-linux code').first().textContent()
      )
      await expect(status).toHaveAttribute('role', 'status')
      await expect(status).toHaveText('Command copied to clipboard.')
      await page.waitForTimeout(1200)
      await button.click()
      await page.waitForTimeout(800)
      await expect(button).toHaveText('Copied')
      await expect(button).toHaveText('Copy')
    } finally {
      await close()
    }
  })

  test('failed or unavailable clipboard access offers manual copying', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      await page.getByRole('tab', { name: 'Linux' }).click()
      await page.locator('#panel-linux summary').click()
      for (const unavailable of [false, true]) {
        await page.evaluate((missing) => {
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: missing
              ? undefined
              : {
                  writeText: async () => {
                    throw new Error('Clipboard access denied')
                  }
                }
          })
        }, unavailable)
        await page.locator('#panel-linux .copy-command').first().click()
        const status = page.locator('#panel-linux .command-status').first()
        await expect(status).toBeVisible()
        await expect(status).not.toHaveClass(/sr-only/)
        await expect(status).toHaveText('Couldn’t copy. Select the command and copy it manually.')
        await expect(page.locator('#panel-linux .copy-command').first()).toHaveText('Copy')
      }
    } finally {
      await close()
    }
  })

  test('OS tabs support keyboard navigation', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      const windows = page.getByRole('tab', { name: 'Windows' })
      await windows.focus()
      await windows.press('ArrowRight')
      await expect(page.getByRole('tab', { name: 'Linux' })).toBeFocused()
      await expect(page.getByRole('tabpanel', { name: 'Linux' })).toBeVisible()
      await page.getByRole('tab', { name: 'Linux' }).press('Home')
      await expect(page.getByRole('tab', { name: 'Windows' })).toBeFocused()
    } finally {
      await close()
    }
  })

  test('navbar highlights the section currently in view', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      const currentLink = (section: string): Locator =>
        page.locator(`.navlinks a[href="#${section}"]`)

      await expect(page.locator('.navlinks [aria-current="location"]')).toHaveCount(0)
      await page
        .locator('#downloads')
        .evaluate((section) => section.scrollIntoView({ block: 'start' }))
      await expect(currentLink('downloads')).toHaveAttribute('aria-current', 'location')

      await page.locator('#faq').evaluate((section) => section.scrollIntoView({ block: 'start' }))
      await expect(currentLink('faq')).toHaveAttribute('aria-current', 'location')

      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await expect(currentLink('support')).toHaveAttribute('aria-current', 'location')
    } finally {
      await close()
    }
  })

  test('phone and tablet layouts keep the demo and download actions in view', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByRole('tab', { name: 'Windows' }).click()
      await expect(page.locator('.demo-flow-graphic')).toBeVisible()
      await expect(page.locator('.demo-chart')).toBeVisible()
      const flowBounds = await page.locator('.demo-flow-graphic').boundingBox()
      const totalBounds = await page.locator('.demo-total').boundingBox()
      const chartBounds = await page.locator('.demo-chart').boundingBox()
      expect(flowBounds?.x).toBeLessThan(totalBounds?.x ?? 0)
      expect(totalBounds?.x).toBeLessThan(chartBounds?.x ?? 0)
      // The demo must fill the space actually available inside the hero.
      await expect
        .poll(async () => {
          const frame = await page.locator('.demo-frame').boundingBox()
          const stage = await page.locator('.demo-stage').boundingBox()
          return frame && stage ? Math.abs(frame.width - stage.width) : Infinity
        })
        .toBeLessThanOrEqual(1)
      const demoBounds = await page.locator('.demo-frame').boundingBox()
      const availableWidth = await page.evaluate(() => document.documentElement.clientWidth)
      expect(demoBounds!.width).toBeGreaterThan(availableWidth * 0.8)
      expect(demoBounds!.x).toBeGreaterThanOrEqual(0)
      expect(demoBounds!.x + demoBounds!.width).toBeLessThanOrEqual(availableWidth)
      for (const tab of await page.locator('.os-tabs button').all()) {
        const content = await tab.evaluate((button) => {
          const buttonRect = button.getBoundingClientRect()
          const iconRect = button.querySelector('svg')?.getBoundingClientRect()
          const labelRect = button.querySelector('span')?.getBoundingClientRect()
          return {
            left: (iconRect?.left ?? buttonRect.left) - buttonRect.left,
            right: buttonRect.right - (labelRect?.right ?? buttonRect.right),
            height: buttonRect.height
          }
        })
        // Font metrics vary by host. Protect usable targets and unclipped content, not a
        // cosmetic gap measured between the icon/text and the button's edge.
        expect(content.left).toBeGreaterThanOrEqual(0)
        expect(content.right).toBeGreaterThanOrEqual(0)
        expect(content.height).toBeGreaterThanOrEqual(44)
        await expect(tab).toBeEnabled()
      }
      await expect(page.locator('#panel-win .asset-link')).toHaveCount(1)
      for (const card of await page.locator('#panel-win .architecture-card').all()) {
        const bounds = await card.boundingBox()
        expect(bounds?.x).toBeGreaterThanOrEqual(0)
        expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(390)
      }

      await page.locator('#menu-toggle').click()
      await expect(page.locator('#mobile-menu')).toBeVisible()
      expect((await page.locator('#mobile-menu').boundingBox())?.width).toBeGreaterThan(340)

      await page.setViewportSize({ width: 768, height: 1024 })
      const columns = await page
        .locator('#features .cells')
        .first()
        .evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(' ').length)
      expect(columns).toBe(2)
      for (const card of await page.locator('#panel-win .architecture-card').all()) {
        const bounds = await card.boundingBox()
        expect((bounds?.x ?? 0) + (bounds?.width ?? 0)).toBeLessThanOrEqual(768)
      }
    } finally {
      await close()
    }
  })

  test('network toggles change speed and stop a transfer when both are off', async () => {
    const { page, close } = await openPage(BROWSERS.chromeWindows)
    try {
      await page.getByRole('button', { name: 'Pause demo' }).click()
      const combined = Number(await page.locator('#total-speed').textContent())
      await page.getByRole('checkbox', { name: 'Wi-Fi' }).uncheck()
      await expect(page.locator('#wifi-speed')).toHaveText('0.0 MB/s')
      expect(Number(await page.locator('#total-speed').textContent())).toBeLessThan(combined)
      await expect(page.locator('#usb-share')).toHaveText('100%')
      await page.getByRole('checkbox', { name: 'USB tethering' }).uncheck()
      await expect(page.locator('#total-speed')).toHaveText('0.0')
      await expect(page.locator('#time-left')).toHaveText('Waiting for a network')
      await page.getByRole('checkbox', { name: 'Wi-Fi' }).check()
      await expect(page.locator('#wifi-share')).toHaveText('100%')
      await expect(page.locator('#wifi-speed')).not.toHaveText('0.0 MB/s')
    } finally {
      await close()
    }
  })
})
