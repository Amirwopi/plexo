/*
 * What's new in each version: the top of its GitHub Release's notes (scripts/release-notes.mjs).
 * A version tag with no entry here doesn't build (.github/workflows/release.yml), so add the
 * entry in the same PR as the version bump, newest first.
 *
 * `kind` is one of new, faster, improved or fixed; `text` may wrap `code` in backticks.
 */
;(function (root) {
  'use strict'

  root.PlexoChangelog = [
    {
      version: 'v1.1.7',
      items: [
        {
          kind: 'new',
          title: 'Dedicated Plexo Ultra Chrome & Firefox browser extension',
          text: 'Shipped the dedicated Plexo Ultra Manifest V3 extension for Chrome/Edge/Brave (`.zip`) and Firefox (`.xpi`, gecko id `plexo-ultra@amirwopi.github.io`) with popup Quick Send, right-click link/media/image/selection capture, ignored file-extension filters, live active-download badge & speed status, and saved Proxy Profile routing.'
        },
        {
          kind: 'improved',
          title: 'Proxy-aware browser bridge & handoff',
          text: 'Extended the localhost browser bridge (`/ping` and `/add`) to expose sanitized enabled proxy profiles and live download metrics, probe captured links through the chosen proxy profile, pre-select that profile in New Download, and hand off explicit manual sends even when initial probing fails.'
        }
      ]
    },
    {
      version: 'v1.1.6',
      items: [
        {
          kind: 'fixed',
          title: 'Pause/resume race at segment boundaries in Rust engine',
          text: 'Fixed a race where pausing right as a segment finished writing its final bytes saved it as `downloading` with 100% progress, causing resume to send an inverted `Range` header (`HTTP 416`) and discard segmented progress into a single-connection restart.'
        }
      ]
    },
    {
      version: 'v1.1.5',
      items: [
        {
          kind: 'fixed',
          title: 'Telegram proxy fallback detection & login error handling',
          text: 'Fixed Telegram direct-connection checks treating GramJS `connect()` returning `false` as connected instead of falling back to enabled proxy profiles, added port `443` fallback for strict HTTP proxies rejecting `CONNECT :80`, cancelled stale sockets on superseding attempts, silenced GramJS probe log spam, and eliminated unhandled login rejections in the Telegram dialog.'
        },
        {
          kind: 'fixed',
          title: 'Windows post-update launch permissions & installer cache',
          text: 'The Windows installer now grants `ALL APPLICATION PACKAGES` read/execute permissions on the install folder during installs and silent auto-updates, and stale cached installers in `plexo-updater\\pending` are cleaned up after updating.'
        },
        {
          kind: 'fixed',
          title: 'Linux multi-network loopback routing & UI alignment',
          text: 'Preserved direct loopback adapter source binding on Linux while keeping localhost proxy routing working on Windows and Linux, aligned the `Ctrl+F` search shortcut hint vertically, and added bottom breathing room in Proxy profiles.'
        }
      ]
    },
    {
      version: 'v1.1.4',
      items: [
        {
          kind: 'new',
          title: 'Automatic Telegram proxy fallback',
          text: 'Telegram checks direct connectivity first and automatically falls back to enabled proxy profiles (SOCKS5, HTTP, HTTPS and SOCKS4), prioritizing previously working and Telegram-named profiles and locking the working proxy for the session.'
        },
        {
          kind: 'new',
          title: 'Proxy connectivity testing & smart host input',
          text: 'Test saved proxy profiles directly from Settings without exposing credentials, and paste `host:port` or `scheme://host:port` endpoints straight into the Host field.'
        },
        {
          kind: 'fixed',
          title: 'Rust localhost proxy binding & proxied URL probing',
          text: 'Fixed native Rust socket binding when routing through localhost proxies (such as `127.0.0.1:10808`) on LAN/IPv6 adapters, enabled proxy routing in `probeUrl` and relink checks, and exposed the proxy selector before probing completes.'
        },
        {
          kind: 'fixed',
          title: 'Fork releases, updater & diagnostics',
          text: 'Pointed auto-updater and GitHub Release links to `Amirwopi/Plexo-Ultra`, fixed `Engine state` getting stuck on `Initializing` in Advanced Debug, and cleaned up failed Telegram client sessions.'
        }
      ]
    },
    {
      version: 'v1.1.3',
      items: [
        {
          kind: 'improved',
          title: 'Windows and Linux releases',
          text: 'Windows and Linux x64 packages are built together from the same versioned release.'
        }
      ]
    },
    {
      version: 'v1.1.2',
      items: [
        {
          kind: 'fixed',
          title: 'Multi-network recovery',
          text: 'A network that keeps failing stops holding up the download and hands its blocks to the other networks, while a network that drops out and comes back is used again. Load balancers that label identical bytes with different ETags no longer fail a download.'
        },
        {
          kind: 'fixed',
          title: 'Stalls and timeouts',
          text: 'Stalled and timed-out connections are retried for as long as the network is there instead of being counted as wrong answers.'
        }
      ]
    },
    {
      version: 'v1.1.1',
      items: [
        {
          kind: 'new',
          title: 'Rust HTTP engine',
          text: 'The main HTTP download engine now runs natively in Rust on Windows and Linux x64, with the TypeScript engine kept as a fallback.'
        },
        {
          kind: 'new',
          title: 'Hardened proxy support',
          text: 'HTTP, HTTPS, SOCKS4 and SOCKS5 proxies now handle IPv6, authentication and strict reply checks, and you can choose a saved proxy profile per download.'
        },
        {
          kind: 'new',
          title: 'Advanced Debug window',
          text: 'Open the new developer console from the title bar or Ctrl+Shift+D for live redacted logs, engine diagnostics, filters, copying and snapshot export.'
        },
        {
          kind: 'fixed',
          title: 'More reliable downloads',
          text: 'Normal quits preserve checkpoints, busy servers are waited out safely, slow connections are refreshed and changed files fail cleanly instead of mixing bytes.'
        }
      ]
    },
    {
      version: 'v1.0.0',
      items: [
        {
          kind: 'new',
          title: 'Telegram downloads',
          text: 'Save videos and files from your Telegram Saved Messages.'
        },
        {
          kind: 'new',
          title: 'Usenet support',
          text: 'Add an NZB file and Plexo downloads it from your news server, then repairs and unpacks it for you. Add a backup server for anything the main one is missing.'
        },
        {
          kind: 'new',
          title: 'Just the files you want',
          text: 'Pick files from a torrent’s folder tree, before it starts or while it runs. You can also see and add trackers.'
        },
        {
          kind: 'new',
          title: 'Runs in the background',
          text: 'Close the window and your downloads keep going from the tray. Progress shows on the taskbar, and a finished download opens in its folder.'
        },
        {
          kind: 'new',
          title: 'Never run out of space',
          text: 'Plexo shows the free space where you save, and warns you before a download won’t fit.'
        },
        {
          kind: 'new',
          title: 'Your queue, your order',
          text: 'Move a queued download up or down, or start it next.'
        },
        {
          kind: 'new',
          title: 'Find any download',
          text: 'Search and filter your downloads as you type.'
        },
        {
          kind: 'new',
          title: 'Refresh a link',
          text: 'Give a stuck download a fresh link and it carries on from where it was.'
        },
        {
          kind: 'new',
          title: 'Crash reports',
          text: 'If something goes wrong, Plexo can send a short report so it can be fixed. Your links, files and networks are never sent. Turn it off anytime in Settings → Privacy.'
        },
        {
          kind: 'improved',
          title: 'See how your networks combine',
          text: 'The combine diagram shows each network’s share, and marks when one joins or drops.'
        },
        {
          kind: 'improved',
          title: 'A default download folder',
          text: 'Pin the folder new downloads go to.'
        },
        {
          kind: 'faster',
          title: 'Smoother downloads',
          text: 'Fewer, larger disk writes, and the window only redraws what changed.'
        },
        {
          kind: 'fixed',
          title: '27 bugs',
          text: 'The little things that used to get in your way.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.15',
      items: [
        {
          kind: 'new',
          title: 'Automatic updates',
          text: 'New versions download in the background and install when you restart. The update button in the bottom bar shows how far along it is. Turn automatic updates off in Settings.'
        },
        {
          kind: 'new',
          title: 'Scheduled downloads',
          text: 'Let downloads run only at set times, like overnight, under Networks → Speed & data limits. Outside those times they wait in the queue. Plexo needs to be running for them to start.'
        },
        {
          kind: 'new',
          title: 'Downloads from your browser',
          text: 'The Plexo extension for Chrome, Edge and Firefox hands a download to Plexo with your sign-in, so files behind a login download as they do in the browser.'
        },
        {
          kind: 'new',
          title: 'Right-click a download',
          text: 'Every action for a download, from Pause to Move file to Trash, is in its right-click menu. Text fields get Cut, Copy and Paste too.'
        },
        {
          kind: 'improved',
          title: 'Easier on busy networks',
          text: 'Downloads on Auto now share each network’s 32 streams instead of each taking 32, and up to four run at once.'
        },
        {
          kind: 'fixed',
          title: 'Smaller fixes',
          text: 'Servers that answered Plexo’s first check with the whole file now download in parallel, and file names sent encoded (like `=?UTF-8?B?…?=`) are saved readable.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.12',
      items: [
        {
          kind: 'new',
          title: 'Torrents',
          text: 'Open magnet links and `.torrent` files. Peers spread across your networks, and you can choose which files to download before it starts or while it runs.'
        },
        {
          kind: 'new',
          title: 'A download queue',
          text: 'Two downloads run at once by default, or set one to eight. The rest wait and start on their own, and finished downloads stay in the list after a restart.'
        },
        {
          kind: 'new',
          title: 'Speed and data limits',
          text: 'Set a total speed limit, a limit per network, and Slow mode for calls. Give a network a daily, weekly or monthly data allowance and Plexo stops using it once it is spent.'
        },
        {
          kind: 'new',
          title: 'Act on many downloads at once',
          text: 'Select downloads to pause, resume, retry, cancel, remove them from the list, or move their files to the Trash.'
        },
        {
          kind: 'new',
          title: 'Fix expired links',
          text: 'Paste a fresh link to the same file and the download carries on from where it stopped.'
        },
        {
          kind: 'improved',
          title: 'A more compact window',
          text: 'Slimmer title bar and header. Speed, the queue, Slow mode, free space and the update button now sit in the bar along the bottom.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.11',
      items: [
        {
          kind: 'faster',
          title: 'More streams, sooner',
          text: 'Each network starts with 8 streams and doubles once they are all receiving, up to 32. Far-away servers fill your connection much faster.'
        },
        {
          kind: 'new',
          title: 'Pick your stream count',
          text: 'Leave it on Auto, or choose a fixed 4, 8, 16 or 32 streams per network on the start screen.'
        },
        {
          kind: 'improved',
          title: 'Backs off when a server asks',
          text: 'If a server turns some streams away or leaves them unanswered, that network drops to the ones it accepted, then gets one more back each minute.'
        },
        {
          kind: 'faster',
          title: 'Quicker finish',
          text: 'A slow block near the end is raced by a free stream sooner, and raced again if that backup gets stuck too.'
        },
        {
          kind: 'improved',
          title: 'Unticking the last network pauses',
          text: 'Switching off the last network pauses the download, and switching one back on resumes it.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.10',
      items: [
        {
          kind: 'new',
          title: 'Switch networks mid-download',
          text: 'Networks can join, leave or be ticked on and off while a download runs. Unplug your phone and the download carries on over Wi-Fi; plug it back in and add it again.'
        },
        {
          kind: 'new',
          title: 'Waits instead of failing',
          text: 'With no network available, a download waits for one to come back. An error keeps the partial file, so you can resume from the error screen.'
        },
        {
          kind: 'faster',
          title: 'Picks its own stream count',
          text: 'Each network starts with 4 streams and Plexo adds more only while they actually add speed, so the streams setting is gone.'
        },
        {
          kind: 'faster',
          title: 'Reuses connections',
          text: 'Each stream keeps one connection open instead of reconnecting for every 8 MB block, which saves a handshake per block.'
        },
        {
          kind: 'improved',
          title: 'Writes straight to your folder',
          text: 'Downloads go into a `.plexo` file in the folder you chose and take their real name when they finish, with no copy at the end.'
        },
        {
          kind: 'improved',
          title: 'Rides out busy servers and sleep',
          text: 'Busy servers are waited out, connections recover when your computer wakes up, and the computer stays awake while a download runs. IPv6 now works on every network you select.'
        },
        {
          kind: 'improved',
          title: 'Windows installer options',
          text: 'Choose where Plexo is installed, and whether it adds a desktop shortcut.'
        }
      ]
    },
    {
      version: 'v1.0.0-rc.9',
      items: [
        {
          kind: 'new',
          title: 'Remembers your settings',
          text: 'Parallel streams and your download folder are kept between launches, and the app opens with them already in place.'
        },
        {
          kind: 'new',
          title: 'Same-network warning',
          text: 'Plexo warns you when two selected connections are on the same local network, since Windows only uses one adapter then.'
        },
        {
          kind: 'improved',
          title: 'Explains single-connection downloads',
          text: 'When a server can’t split a download, the app now says why only one connection can be used.'
        },
        {
          kind: 'fixed',
          title: 'Smaller fixes',
          text: 'Downloading to a drive root on Windows (like `D:\\`) works, pause and cancel stay visible on small windows, and a dismissed update prompt stays dismissed.'
        }
      ]
    }
  ]
})(typeof window !== 'undefined' ? window : module.exports)
