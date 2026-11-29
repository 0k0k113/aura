// app/tray.ts
import { Tray, Menu, BrowserWindow, nativeImage, Notification, clipboard } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import type { RpcStatus } from './rpc'

/**
 * What the tray needs from the presence layer. Structural rather than the
 * concrete class so the tray is indifferent to whether it is handed a single
 * connection or the multi-client pool.
 */
export interface TrayPresence {
  getStatus(): RpcStatus
  clearActivity(): void
}
import { collectResourceMetrics } from './metrics'

/**
 * The updater's line in the menu (app/updater.ts): "Restart to update to vX"
 * while an update waits, "Download aura vX" for a copy that cannot update
 * itself, and a greyed line while one downloads or goes in. Nothing at all
 * otherwise. Structural, so tests can hand in a fake.
 */
export interface TrayUpdates {
  item(): { label: string; action: 'restart' | 'download' | null } | null
  act(action: 'restart' | 'download'): void
  /** Called on every change of the item; returns the unsubscribe. */
  subscribe(listener: () => void): () => void
  diagnostics(): unknown
}

function resolveFirstExisting(paths: string[]): string | null {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p
    } catch {}
  }
  return null
}

function loadTrayImage(): Electron.NativeImage {
  // Prefer platform-appropriate tray assets from the packaged resources first,
  // then the project-root build/, then legacy assets/
  const candidates: string[] = []

  // Packaged resources path (when built)
  const resBuild = path.join(process.resourcesPath, 'build')
  const resCandidates =
    process.platform === 'darwin'
      ? [
          path.join(resBuild, 'trayColor.png'),
          path.join(resBuild, 'trayTemplate.png'),
          path.join(resBuild, 'tray.png'),
          path.join(resBuild, 'icon.png')
        ]
      : process.platform === 'win32'
      ? [
          path.join(resBuild, 'tray.png'),
          path.join(resBuild, 'icon.png'),
          path.join(resBuild, 'icon.ico')
        ]
      : [path.join(resBuild, 'tray.png'), path.join(resBuild, 'icon.png')]

  candidates.push(...resCandidates)

  // Inside the asar archive: `files` packs `build/**/*` into the app bundle, so
  // the icons live at app.asar/build — NOT in Contents/Resources/build.
  //
  // This is why no tray icon ever appeared on a packaged build. tsc emits a
  // FLAT dist (dist/tray.js, not dist/app/tray.js), so __dirname is
  // app.asar/dist and the '../../build' below resolves to
  // Contents/Resources/build — the same non-existent path the resourcesPath
  // candidates already covered. Every candidate missed, loadTrayImage fell
  // through to nativeImage.createEmpty(), and `new Tray(<empty image>)`
  // produces a real but INVISIBLE menu bar item: the menu is there, nothing is
  // drawn, and everything behind it (including "Copy diagnostics") is
  // unreachable. Electron's fs and nativeImage both read through asar, so this
  // path works packaged; the ones below still cover unpacked layouts.
  const asarBuild = path.join(__dirname, '../build')
  candidates.push(
    ...(process.platform === 'darwin'
      ? [
          path.join(asarBuild, 'trayColor.png'),
          path.join(asarBuild, 'trayTemplate.png'),
          path.join(asarBuild, 'tray.png'),
          path.join(asarBuild, 'icon.png'),
        ]
      : process.platform === 'win32'
      ? [
          path.join(asarBuild, 'tray.png'),
          path.join(asarBuild, 'icon.png'),
          path.join(asarBuild, 'icon.ico'),
        ]
      : [path.join(asarBuild, 'tray.png'), path.join(asarBuild, 'icon.png')]),
  )

  // Dev build folder at project root (sibling to dist/)
  const localBuild = path.join(__dirname, '../../build')
  const devCandidates =
    process.platform === 'darwin'
      ? [
          path.join(localBuild, 'trayColor.png'),
          path.join(localBuild, 'trayTemplate.png'),
          path.join(localBuild, 'tray.png'),
          path.join(localBuild, 'icon.png')
        ]
      : process.platform === 'win32'
      ? [
          path.join(localBuild, 'tray.png'),
          path.join(localBuild, 'icon.png'),
          path.join(localBuild, 'icon.ico')
        ]
      : [path.join(localBuild, 'tray.png'), path.join(localBuild, 'icon.png')]

  candidates.push(...devCandidates)

  // Legacy fallback (old path)
  candidates.push(path.join(__dirname, '../assets/tray-icon.png'))

  const chosen = resolveFirstExisting(candidates)
  let img = chosen ? nativeImage.createFromPath(chosen) : nativeImage.createEmpty()

  if (img.isEmpty()) {
    // Say so. An empty image still produces a real Tray — macOS just draws
    // nothing, so the menu bar item is invisible and everything behind it is
    // unreachable. That failed silently for the whole life of the app; the one
    // thing worse than no icon is no icon and no explanation.
    console.error(
      '[Tray] No tray icon could be loaded — the menu bar item will be INVISIBLE. Searched:\n  ' +
        candidates.join('\n  '),
    )
    return nativeImage.createEmpty()
  }

  // macOS: the brand mark in colour (trayColor.png, black disc and pink ring,
  // with its @2x beside it). It used to be a template image, which macOS draws
  // from the alpha alone in the menu bar's tint: the mark came out as an empty
  // outlined circle that read as a placeholder. Only a *Template file is
  // still drawn as one (the fallback when the colour file is missing).
  if (process.platform === 'darwin') {
    if (/Template(@2x)?\.png$/.test(chosen ?? '')) {
      try {
        img.setTemplateImage(true)
      } catch {}
    }
    return img
  }

  // Windows/Linux prefer small explicit size
  return img.resize({ width: 16, height: 16 })
}

/**
 * `getWindow` is a getter, not a window.
 *
 * On macOS closing the window does not quit the app — `app.on('activate')`
 * builds a NEW BrowserWindow. A captured reference would still point at the
 * destroyed one, so every tray action ("Open unreleased.world", "Clear All
 * Data") silently targeted a window that no longer existed for the rest of
 * the session. Resolving it per click always finds the live window.
 */
export function createTray(
  getWindow: () => BrowserWindow | null,
  rpc: TrayPresence | null,
  /**
   * Show the window, making a new one when there is none. "Open
   * unreleased.world" used to only show the existing window, so once it had
   * been closed (macOS kept the app running in the menu bar) the item did
   * nothing at all.
   */
  openWindow: () => void = () => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
    }
  },
  updates?: TrayUpdates,
): Tray {
  let icon: Electron.NativeImage

  try {
    icon = loadTrayImage()
  } catch (error) {
    console.warn('[Tray] Failed to load tray icon, using empty image:', error)
    icon = nativeImage.createEmpty()
  }

  const tray = new Tray(icon)
  tray.setToolTip('aura')

  // Presence failing used to be entirely invisible — no window, no devtools,
  // no indicator. The status line below is the one place a user can look.
  //
  // It deliberately describes a STATE and nothing that ticks. It used to end
  // with `(${activitiesSent} updates sent)`, and that counter is why the tray
  // rebuilt its entire native menu every five seconds for an entire listening
  // session: the label changed on essentially every refresh, so the "has
  // anything changed" question could never be answered with "no". The exact
  // count is still available under "Copy diagnostics", where reading it does
  // not cost a menu rebuild.
  let lastStatus = ''

  const describeStatus = (): string => {
    if (!rpc) return 'Discord: unavailable (build is missing DISCORD_CLIENT_ID)'
    const status = rpc.getStatus()
    if (!status.connected) return 'Discord: not connected — is Discord running?'
    if (!status.hasUser) return 'Discord: connected, but not identified — restart Discord'
    if (status.activitiesSent === 0) return 'Discord: connected — waiting for the site to send'
    return 'Discord: active'
  }

  const updateItem = () => {
    try {
      return updates?.item() ?? null
    } catch {
      return null
    }
  }

  // What the menu shows: redrawn only when this changes (see the timer below).
  const menuKey = () => `${describeStatus()}|${updateItem()?.label ?? ''}`

  const buildMenu = () => {
    const update = updateItem()
    return Menu.buildFromTemplate([
    { label: 'aura', enabled: false },
    { label: describeStatus(), enabled: false },
    ...(update
      ? [
          {
            label: update.label,
            enabled: update.action !== null,
            click: () => {
              if (update.action) updates?.act(update.action)
            },
          },
        ]
      : []),
    {
      label: 'Copy diagnostics',
      click: () => {
        const report = {
          appVersion: require('electron').app.getVersion(),
          url: getWindow()?.webContents?.getURL() ?? null,
          discord: rpc ? rpc.getStatus() : { connected: false, reason: 'RPC not initialized' },
          // CPU and memory per process, with uptime. A slowdown report is
          // otherwise unfalsifiable once the app has been quit.
          resources: collectResourceMetrics(),
          // What the updater did last, and why (no secrets: versions, states, reasons).
          update: updates ? updates.diagnostics() : null,
        }
        clipboard.writeText(JSON.stringify(report, null, 2))
        new Notification({
          title: 'aura',
          body: 'Diagnostics copied to the clipboard',
        }).show()
      },
    },
    { type: 'separator' },
    {
      label: 'Open unreleased.world',
      click: () => openWindow()
    },
    {
      label: 'Clear Presence Cache',
      click: () => {
        try {
          if (rpc) rpc.clearActivity()
          new Notification({
            title: 'aura',
            body: 'Presence cache cleared'
          }).show()
        } catch (e) {
          console.error('[Tray] Failed to clear presence cache:', e)
        }
      }
    },
    {
      label: 'Clear All Data',
      click: async () => {
        const window = getWindow()
        if (window && !window.isDestroyed() && window.webContents) {
          try {
            await window.webContents.executeJavaScript(
              `
              try {
                localStorage.removeItem('rp_user');
                localStorage.removeItem('rp_sid');
              } catch (e) {
                console.error('Failed to clear localStorage:', e);
              }
            `,
              true
            )

            const session = window.webContents.session
            await session.clearStorageData({
              storages: [
                'cookies',
                'localstorage',
                'indexdb',
                'websql',
                'cachestorage',
                'serviceworkers',
                'filesystem'
              ]
            })
            await session.clearCache()
            await session.clearCodeCaches({})
            await session.clearAuthCache()
            await session.clearHostResolverCache()

            window.webContents.clearHistory()

            if (rpc) {
              rpc.clearActivity()
            }

            window.reload()

            new Notification({
              title: 'aura',
              body: 'All app data cleared'
            }).show()
          } catch (error) {
            console.error('[Tray] Failed to clear all data:', error)
          }
        }
      }
    },
    { type: 'separator' },
    { label: 'Quit', role: 'quit' }
  ])
  }

  let lastMenuKey = menuKey()
  lastStatus = describeStatus()
  tray.setContextMenu(buildMenu())
  tray.setToolTip(`aura — ${lastStatus}`)

  // An update's line comes and goes at once, not at the next five-second tick.
  updates?.subscribe(() => {
    if (tray.isDestroyed()) return
    const key = menuKey()
    if (key === lastMenuKey) return
    lastMenuKey = key
    tray.setContextMenu(buildMenu())
  })

  // Keep the status line honest — but ONLY redraw when it actually changed.
  //
  // This used to rebuild unconditionally every five seconds, constructing a
  // fresh native menu (on macOS an NSMenu plus one NSMenuItem per entry) and
  // handing it to the OS — ~480 times over a 40-minute session, for a menu
  // nobody had open. Skipping the no-op rebuilds is worth doing on its own.
  //
  // It is NOT, however, why the app made a MacBook slow, and this comment used
  // to claim it was. One native menu every five seconds is nowhere near a
  // thermal load, and the user reproduced the slowdown on a build that already
  // contained this fix. The real cause was elsewhere: the window was created
  // with `backgroundThrottling: false` (see main.ts), which kept the renderer
  // painting and the GPU compositing an invisible surface for the whole
  // session. Left here as a caution — the fact that a fix is real does not
  // make it the fix for the symptom you were chasing.
  const statusTimer = setInterval(() => {
    if (tray.isDestroyed()) {
      clearInterval(statusTimer)
      return
    }
    try {
      const status = describeStatus()
      const key = menuKey()
      if (key === lastMenuKey) return
      lastMenuKey = key
      tray.setContextMenu(buildMenu())
      if (status !== lastStatus) {
        lastStatus = status
        tray.setToolTip(`aura — ${status}`)
      }
    } catch {
      clearInterval(statusTimer)
    }
  }, 5000)

  tray.on('click', () => {
    const window = getWindow()
    if (window && !window.isDestroyed() && window.isVisible()) window.hide()
    else openWindow()
  })

  return tray
}
