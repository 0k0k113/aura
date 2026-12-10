// app/main.ts
import * as dotenv from 'dotenv'
import * as path from 'path'
import * as fs from 'fs'

function loadEnvironment(): void {
  const envPaths = [
    path.join(__dirname, '../.env'),
    path.join(__dirname, '../../.env'),
    path.join(process.resourcesPath || '', '.env')
  ]

  for (const envPath of envPaths) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath })
      break
    }
  }
}

loadEnvironment()

import { app, BrowserWindow, dialog, ipcMain, shell, Notification, nativeImage, nativeTheme, screen, type MessageBoxOptions } from 'electron'
import { execFile, spawn } from 'child_process'
import { DiscordRpcPool } from './rpcPool'
import { loadFlavorPrefs, saveFlavorPrefs, isFlavor } from './clientPrefs'
import { collectResourceMetrics } from './metrics'
import { createPresenceActivity } from './presence'
import { createTray } from './tray'
import { buildAllowedOrigins, isOriginAllowed, normalizeOrigin, ORIGINS_ARGV_PREFIX } from './origins'
import { buildContentSecurityPolicy } from './csp'
import { attachFullScreenExit, type FullScreenExit } from './fullscreen'
import {
  MEMORY_FILE as TITLE_BAR_MEMORY_FILE,
  TITLE_BAR_ARGV_PREFIX,
  TITLE_BAR_CHANGED,
  attachTitleBar,
  readTitleBarMemory,
  titleBarModeFor,
  titleBarWindowOptions,
  windowBackground,
  writeTitleBarMemory,
  type TitleBar,
  type TitleBarMode,
} from './titleBar'
import {
  DEEP_LINK_SCHEME,
  HANDOFF_MAX_AGE_MS,
  findDeepLinkInArgv,
  parseAuthDeepLink,
  protocolClientTarget,
  type AuthHandoff,
} from './deepLink'
import { z } from 'zod'
import { AURA_UPDATE_PUBLIC_KEY_PEM } from './updateCore'
import { runFile } from './updateApply'
import { Updater } from './updater'
import { MEDIA_STATE, attachThumbar, parseMediaState, watchTaskbar, type Thumbar, type TaskbarWatch } from './thumbar'

const START_URL = process.env.ELECTRON_APP_URL || 'https://unreleased.world'

// Apex and www are the same site. Comparing raw origin strings is what broke
// presence before — see app/origins.ts for the full story.
const ALLOWED_ORIGINS = buildAllowedOrigins(START_URL)

let mainWindow: BrowserWindow | null = null
// Esc's way out of full screen for the current window (app/fullscreen.ts).
let fullScreenExit: FullScreenExit | null = null
// The window's buttons in the site's top bar, for the current window (app/titleBar.ts).
let titleBar: TitleBar | null = null
// Previous, Play/Pause and Next in the taskbar preview, for the current window, on Windows (app/thumbar.ts).
let thumbar: Thumbar | null = null
// The taskbar's colours, which the buttons' glyphs are drawn for (app/thumbar.ts). Null until the app is ready.
let taskbar: TaskbarWatch | null = null
let rpc: DiscordRpcPool | null = null
// aura updating itself (app/updater.ts). Null until the app is ready, and if it could not start.
let updater: Updater | null = null

// A sign-in the browser handed back (app/deepLink.ts), held until the page
// takes it through 'auth:take-handoff'. Pull, not push: the link can arrive
// while the page is still loading (a cold start by the link itself), and a
// message sent before the page listens would be lost. One at a time; a newer
// link replaces an older one.
let pendingHandoff: { link: AuthHandoff; at: number } | null = null
let lastSeekSeq = -1
let lastTrackId: string | undefined
let lastPosition = -1
let lastIsPlaying: boolean | undefined
const debugEnabled = process.env.UNRL_PRESENCE_LOG === '1'
let seq = 0

// Diagnostics for `presence:ping`. Without these, "presence isn't working" is
// unanswerable: there is no way to tell whether the web app never called, the
// origin gate rejected it, or Discord refused the activity.
const diagnostics = {
  updatesReceived: 0,
  updatesRejectedOrigin: 0,
  updatesRejectedSchema: 0,
  activitiesBuilt: 0,
  lastPayloadAt: null as number | null,
  lastActivity: null as { details?: string; largeImageKey?: string } | null,
  lastRejection: null as string | null,
}

/**
 * Presence updates arrive on every position tick — several times a second while
 * a track plays. Logging them unconditionally flooded the console and kept a
 * reference to every payload, so the whole IPC path is gated behind
 * UNRL_PRESENCE_LOG=1.
 */
function debugLog(message: string, data?: unknown): void {
  if (!debugEnabled) return
  if (data === undefined) console.log(message)
  else console.log(message, data)
}

// A zod object strips keys it doesn't declare. This schema used to omit
// `album_type`, `album_tracks_count`, `is_single` and `track_image_url`, so
// every single one of those fields was silently deleted between the preload
// (which forwards them correctly) and `createPresenceActivity` (which needs
// them to tell a single apart from an album). Single/album art selection
// therefore always fell through to the weak "album title == track title"
// heuristic. Every field the preload sends must be declared here.
const presencePayloadSchema = z.object({
  context: z.enum(['browsing', 'artist', 'track', 'profile']).optional(),
  artist_name: z.string().max(128).optional(),
  artist_id: z.string().optional(),
  track_title: z.string().max(128).optional(),
  album_name: z.string().max(128).optional(),
  album_type: z.string().max(128).optional(),
  album_tracks_count: z.number().optional(),
  is_single: z.boolean().optional(),
  track_image_url: z.string().max(300).optional(),
  // Resolved server-side from the admin-managed alias table. When present it
  // wins over any key this process would derive from the artist/album name —
  // that is the whole point of aliases (Discord rejects a lot of real titles).
  asset_key: z.string().max(32).optional(),
  asset_text: z.string().max(128).optional(),
  deep_link: z.string().max(300).optional(),
  // The artist's page, opened from the card's artist line (presence.ts).
  artist_url: z.string().max(300).optional(),
  timestamp: z.number().optional(),
  position_ms: z.number().optional(),
  duration_ms: z.number().optional(),
  is_playing: z.boolean().optional(),
  seek_seq: z.number().optional(),
  track_id: z.string().optional(),
  trace_id: z.string().optional()
})

/** The window to the front (or a new one, if the last was closed on macOS). */
function bringWindowForward(): void {
  if (!app.isReady()) return
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

/**
 * A link the OS handed over (open-url, or a command line). Anything that is
 * not a well-formed sign-in link is ignored, and nothing about it is logged:
 * until the page redeems it, the handoff in it is a credential.
 */
function acceptDeepLink(raw: string | null | undefined): void {
  if (!raw) return
  const link = parseAuthDeepLink(raw)
  if (!link) {
    console.warn('[DeepLink] Ignored a link that is not an aura sign-in')
    return
  }
  pendingHandoff = { link, at: Date.now() }
  bringWindowForward()
  // A page that is already listening takes it now; one still loading takes it when it subscribes.
  const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null
  if (contents && !contents.isDestroyed()) contents.send('auth:handoff-ready')
}

/**
 * The OS opens sign-in links with this app. electron-builder's `protocols`
 * declares the scheme for macOS (Info.plist) and Linux (the .desktop file);
 * Windows learns it here, in the user's registry (HKCU\Software\Classes),
 * which is also what keeps it pointing at this copy after an update.
 */
function registerProtocolClient(): void {
  try {
    const target = protocolClientTarget({
      defaultApp: Boolean(process.defaultApp),
      appPath: process.defaultApp && process.argv[1] ? path.resolve(process.argv[1]) : null,
      execPath: process.execPath,
      portableExecutable: process.env.PORTABLE_EXECUTABLE_FILE || null,
    })
    const ok = target.path
      ? app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, target.path, target.args ?? [])
      : app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME)
    if (!ok) console.warn(`[DeepLink] The OS did not register ${DEEP_LINK_SCHEME}: sign-in links will not open the app`)
  } catch (error) {
    // Email and password still work; only the browser's way back is missing.
    console.warn('[DeepLink] Registering the sign-in scheme failed:', error)
  }
}

function createWindow(): void {
  // Windows (and Linux) drew the window's frame and Electron's default menu bar
  // (File, Edit, View, Window, Help) in the system's light colours: a white
  // strip across the top of an all-black app. A dark theme makes Windows draw
  // the title bar dark; the menu bar is hidden below, its shortcuts (reload,
  // zoom, full screen: F11) still work, and Esc leaves full screen too, once no
  // text field has the cursor (app/fullscreen.ts). The site has no "system" theme
  // (enableSystem off), so the page itself does not change. macOS keeps its
  // own frame, as before.
  if (process.platform !== 'darwin') nativeTheme.themeSource = 'dark'

  // The window's buttons in the site's own top bar (app/titleBar.ts): on
  // Windows and macOS, once the site has said it is ready for that (it said so
  // in an earlier start, remembered in userData). Until then, and on Linux,
  // the frame exactly as before. Anything going wrong here means the frame.
  const titleBarMemoryFile = path.join(app.getPath('userData'), TITLE_BAR_MEMORY_FILE)
  const titleBarRemembered = readTitleBarMemory(titleBarMemoryFile, fs)
  let titleBarMode: TitleBarMode = 'frame'
  let titleBarOptions: ReturnType<typeof titleBarWindowOptions> = {}
  try {
    titleBarMode = titleBarModeFor(process.platform, titleBarRemembered)
    titleBarOptions = titleBarWindowOptions(process.platform, titleBarMode, titleBarRemembered?.theme)
  } catch (error) {
    console.error('[Main] Could not decide the title bar; keeping the frame:', error)
    titleBarMode = 'frame'
    titleBarOptions = {}
  }

  const makeWindow = (mode: TitleBarMode, extra: ReturnType<typeof titleBarWindowOptions>) => new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    ...extra,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The sandboxed preload cannot import ./origins (its `require` is a
      // polyfill limited to a few Electron built-ins), so the allow-list
      // travels as a process argument. One list, one owner, no drift. The
      // title bar's mode travels the same way (app/titleBar.ts).
      additionalArguments: [ORIGINS_ARGV_PREFIX + JSON.stringify(ALLOWED_ORIGINS), TITLE_BAR_ARGV_PREFIX + mode],
      webSecurity: true,
      autoplayPolicy: 'no-user-gesture-required' as any,
      // Deliberately left at Chromium's default (throttling ENABLED).
      //
      // This used to be `false`, and that one line is what let a listening
      // session heat up a fanless MacBook until the whole machine slowed down.
      // Electron implements the flag by setting `disable_hidden_`, which turns
      // `RenderWidgetHostImpl::WasHidden()` into a no-op — permanently. That is
      // the function that tells the renderer to stop producing frames when the
      // window is occluded, and it is also what drops the process off
      // foreground priority. With it disabled, a window sitting behind another
      // app kept painting and kept the GPU compositing a surface nobody could
      // see, at foreground QoS, for as long as the app was open.
      //
      // Nothing here needed it. Presence is pushed by the site, and the site
      // ticks off the `<audio>` element's `timeupdate` plus a heartbeat
      // interval — no requestAnimationFrame anywhere in that path. Media events
      // are dispatched by the media pipeline, not a throttled task queue, and
      // Chromium exempts audible pages from intensive timer throttling and from
      // page freezing entirely; a background tab plays music indefinitely under
      // the default. The worst case is that the heartbeat is aligned to one
      // wake-up per second, and the RPC layer already throttles to 1000ms.
      //
      // If App Nap ever needs defeating, that is a different subsystem — use
      // powerSaveBlocker('prevent-app-suspension'), which does not disable
      // renderer visibility throttling.
    },
    backgroundColor: windowBackground(mode, titleBarRemembered?.theme),
    title: 'aura'
  })

  // A window with the overlay that cannot be made is made with the frame: never no window at all.
  try {
    mainWindow = makeWindow(titleBarMode, titleBarOptions)
  } catch (error) {
    if (titleBarMode === 'frame') throw error
    console.error('[Main] Could not make the window with its buttons over the page; using the frame:', error)
    titleBarMode = 'frame'
    titleBarOptions = {}
    mainWindow = makeWindow(titleBarMode, titleBarOptions)
  }

  if (process.platform !== 'darwin') mainWindow.setMenuBarVisibility(false)

  // Full screen has no title bar on Windows, so nothing on screen led back out
  // of it (app/fullscreen.ts): Esc leaves it now, and the page hears when the
  // window enters and leaves it, to draw its own way out. In a try, like the
  // CSP below: window setup must never stop the page from loading.
  try {
    fullScreenExit = attachFullScreenExit(mainWindow)
  } catch (error) {
    console.error('[Main] Failed to wire the way out of full screen; continuing without it:', error)
  }

  // The site's word that it is ready for the overlay, its colours, and the
  // safe band for a page that never says it (app/titleBar.ts). In a try, like
  // the two around it: window setup must never stop the page from loading.
  try {
    titleBar = attachTitleBar(mainWindow, {
      platform: process.platform,
      mode: titleBarMode,
      remembered: titleBarRemembered,
      isSiteUrl: (url) => isOriginAllowed(url, ALLOWED_ORIGINS),
      remember: (siteReady, theme) => {
        writeTitleBarMemory(titleBarMemoryFile, siteReady, theme, fs)
      },
    })
    // The page's first look at the window's state (a reload of a maximized window, say).
    const contents = mainWindow.webContents
    const window = mainWindow
    contents.on('did-finish-load', () => {
      if (titleBarMode !== 'overlay' || window.isDestroyed() || contents.isDestroyed()) return
      contents.send(TITLE_BAR_CHANGED, { maximized: window.isMaximized(), fullScreen: window.isFullScreen() })
    })
  } catch (error) {
    console.error('[Main] Failed to wire the title bar; continuing without it:', error)
  }

  // Previous, Play/Pause and Next under the window's preview in the taskbar,
  // on Windows (app/thumbar.ts): none until the site says what plays
  // ('media:state' below), gone with the page, back after the window is
  // shown again. In a try, like the others: window setup must never stop the
  // page from loading.
  try {
    thumbar = attachThumbar(mainWindow, {
      platform: process.platform,
      makeIcon: (pixels, size) => nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 1 }),
      scaleFactor: () => screen.getPrimaryDisplay().scaleFactor,
      taskbarTheme: () => (taskbar ? taskbar.theme() : 'dark'),
    })
  } catch (error) {
    console.error('[Main] Failed to wire the taskbar media buttons; continuing without them:', error)
  }

  // Registered WITHOUT a filter, deliberately.
  //
  // A previous version passed `{ urls: [...] }` here to skip the round trip for
  // media and XHR, which is a real saving — and it shipped a completely black
  // window. Everything between `new BrowserWindow()` and `loadURL()` below runs
  // inside this function, so anything that throws in the gap leaves a created,
  // visible window with `backgroundColor: '#000000'` and no page in it, and
  // aborts the rest of app.whenReady() (taking the tray with it). Electron
  // validates each entry in `urls` as a Chrome match pattern and throws on one
  // it cannot parse; the generated list included ports and a `www.`-prefixed
  // loopback address, and none of that is exercised by unit tests or by CI,
  // which never launches the app.
  //
  // The optimization is still worth having, but it needs `types: ['mainFrame',
  // 'subFrame']` — CSP only means anything on a document — rather than
  // hand-built URL patterns, and it needs verifying against a real launch
  // before it goes anywhere near a release.
  //
  // The try/catch is the actual lesson: page load must not be reachable from a
  // failure in window setup.
  //
  // The policy itself lives in app/csp.ts, where tests/csp.test.js pins it.
  // It names Cloudflare (script-src and frame-src) since 1.0.5: without that
  // the site's sign-in check (Turnstile) cannot load here, and Supabase
  // refuses every email sign-in made in the app.
  try {
    const contentSecurityPolicy = buildContentSecurityPolicy(ALLOWED_ORIGINS)
    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [contentSecurityPolicy]
      }
    })
    })
  } catch (error) {
    // Losing the CSP is bad. Losing the whole window is worse, and that is what
    // a throw here used to do — silently, with no error surface at all.
    console.error('[Main] Failed to install the CSP handler; continuing without it:', error)
  }

  // Set Chrome-like User Agent for better compatibility
  const chromeVersion = process.versions.chrome || '120.0.0.0'
  const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`
  mainWindow.webContents.setUserAgent(ua)

  // Debug: Range header instrumentation (MEDIA_DEBUG=1)
  if (process.env.MEDIA_DEBUG === '1') {
    let lastRangeLog = 0
    const RANGE_LOG_DEBOUNCE_MS = 2000

    mainWindow.webContents.session.webRequest.onBeforeSendHeaders(
      { urls: ['*://*/api/media/*'] },
      (details, callback) => {
        const now = Date.now()
        if (now - lastRangeLog >= RANGE_LOG_DEBOUNCE_MS) {
          const hasRange = !!details.requestHeaders['Range']
          console.log('[MediaDebug] Request to /api/media/* - Range header:', hasRange ? 'present' : 'absent')
          lastRangeLog = now
        }
        callback({ requestHeaders: details.requestHeaders })
      }
    )
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isOriginAllowed(url, ALLOWED_ORIGINS)) {
      event.preventDefault()
      // Only hand genuine web URLs to the OS; never shell out on a parse failure.
      if (normalizeOrigin(url)?.startsWith('http')) {
        shell.openExternal(url)
      }
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    fullScreenExit = null
    titleBar = null
    thumbar?.dispose()
    thumbar = null
  })

  mainWindow.loadURL(START_URL).catch(err => {
    console.error('[Main] Failed to load URL:', err)
  })

  if (!app.isPackaged) {
    mainWindow.webContents.openDevTools()
  }
}

function setupIPC(): void {
  ipcMain.on('presence:update', (event, payload) => {
    try {
      // `senderFrame` is nullable in Electron 30+ (the frame can be gone by the
      // time the message is processed); fail closed if it is.
      diagnostics.updatesReceived++
      diagnostics.lastPayloadAt = Date.now()

      const senderOrigin = event.senderFrame?.url
      if (!isOriginAllowed(senderOrigin, ALLOWED_ORIGINS)) {
        diagnostics.updatesRejectedOrigin++
        diagnostics.lastRejection = `origin not allowed: ${senderOrigin}`
        console.warn('[IPC] Presence update from disallowed origin:', senderOrigin)
        return
      }

      const validated = presencePayloadSchema.safeParse(payload)
      if (!validated.success) {
        diagnostics.updatesRejectedSchema++
        diagnostics.lastRejection = `schema: ${validated.error.issues.map(i => `${i.path.join('.')} ${i.message}`).join('; ')}`
        console.warn('[IPC] Invalid presence payload:', diagnostics.lastRejection)
        return
      }

      if (!rpc) {
        diagnostics.lastRejection = 'Discord RPC not initialized (missing DISCORD_CLIENT_ID?)'
        console.warn('[IPC] RPC not initialized')
        return
      }

      const payloadWithConvertedTimestamp = {
        ...validated.data,
        timestamp: validated.data.timestamp ? Math.floor(validated.data.timestamp / 1000) : undefined
      }

      const traceId = validated.data.trace_id
      debugLog(`[IPC:${traceId}] Received presence payload:`, {
        context: payloadWithConvertedTimestamp.context,
        track_title: payloadWithConvertedTimestamp.track_title,
        artist_name: payloadWithConvertedTimestamp.artist_name,
        artist_id: payloadWithConvertedTimestamp.artist_id,
        is_playing: payloadWithConvertedTimestamp.is_playing,
        position_ms: payloadWithConvertedTimestamp.position_ms
      })

      const currentUrl = mainWindow?.webContents.getURL() || ''
      const activity = createPresenceActivity(currentUrl, payloadWithConvertedTimestamp)

      if (activity) {
        diagnostics.activitiesBuilt++
        diagnostics.lastActivity = {
          details: activity.details,
          largeImageKey: activity.largeImageKey,
        }
        debugLog(`[IPC:${traceId}] Created Discord activity:`, {
          name: activity.name,
          details: activity.details,
          largeImageKey: activity.largeImageKey,
          largeImageText: activity.largeImageText,
          hasTimestamp: !!activity.startTimestamp
        })
      } else {
        debugLog(`[IPC:${traceId}] Nothing to show — clearing presence`, {
          context: validated.data.context,
          is_playing: validated.data.is_playing,
        })
      }

      // Bookkeeping runs for EVERY payload, including the ones that show
      // nothing. It used to sit inside `if (activity)`, which was harmless
      // while a pause still produced a card — now a pause produces none, and
      // skipping the update would leave `lastIsPlaying` stuck on `true`, so
      // pressing play again would not read as a play-state change and the card
      // would come back throttled instead of instantly.
      {
        let bypassThrottle = false

        const currentTrackId = validated.data.track_id || `${validated.data.track_title}_${validated.data.artist_name}`
        const hasTrackInfo =
          validated.data.track_title || validated.data.artist_name || validated.data.position_ms !== undefined
        const isTrackChange =
          hasTrackInfo && currentTrackId !== lastTrackId && currentTrackId !== '_undefined'
        const isSeek = validated.data.seek_seq !== undefined && validated.data.seek_seq > lastSeekSeq

        const positionDeviation =
          validated.data.position_ms !== undefined && lastPosition >= 0
            ? Math.abs(validated.data.position_ms - lastPosition)
            : 0
        const isSignificantJump = positionDeviation >= 1500

        const isTrackEnd =
          validated.data.position_ms !== undefined &&
          validated.data.duration_ms !== undefined &&
          validated.data.duration_ms > 0 &&
          validated.data.position_ms >= validated.data.duration_ms - 500 &&
          validated.data.is_playing === false

        // Detect transition from playing to browsing (for timestamp clearing)
        const wasPreviouslyPlaying = lastTrackId !== undefined
        const isNowBrowsing =
          validated.data.context === 'browsing' || (!hasTrackInfo && validated.data.is_playing !== true)
        const isBrowsingTransition = wasPreviouslyPlaying && isNowBrowsing

        // Detect pause/play transitions (for artist-browsing fallback)
        const isPlayStateChange =
          validated.data.is_playing !== lastIsPlaying && lastIsPlaying !== undefined

        if (isTrackChange) {
          debugLog(
            `[IPC] Track change detected, bypassing throttle ${traceId ? `[${traceId}]` : ''}`
          )
          lastTrackId = currentTrackId
          lastSeekSeq = validated.data.seek_seq ?? -1
          lastPosition = validated.data.position_ms ?? -1
          bypassThrottle = true
        } else if (isTrackEnd) {
          debugLog(
            `[IPC] Track end detected, bypassing throttle for next track or browsing ${
              traceId ? `[${traceId}]` : ''
            }`
          )
          lastTrackId = undefined
          lastSeekSeq = -1
          lastPosition = -1
          bypassThrottle = true
        } else if (isBrowsingTransition) {
          debugLog(
            `[IPC] Browsing transition detected, bypassing throttle to clear timestamps ${
              traceId ? `[${traceId}]` : ''
            }`
          )
          lastTrackId = undefined
          lastSeekSeq = -1
          lastPosition = -1
          bypassThrottle = true
        } else if (isSeek && validated.data.seek_seq !== undefined) {
          debugLog(
            `[IPC] Seek detected, bypassing throttle ${traceId ? `[${traceId}]` : ''}`
          )
          lastSeekSeq = validated.data.seek_seq
          lastPosition = validated.data.position_ms ?? -1
          bypassThrottle = true
        } else if (isSignificantJump) {
          debugLog(
            `[IPC] Significant position jump detected, bypassing throttle ${
              traceId ? `[${traceId}]` : ''
            }`
          )
          lastPosition = validated.data.position_ms ?? -1
          bypassThrottle = true
        } else if (validated.data.position_ms !== undefined) {
          lastPosition = validated.data.position_ms
        }

        // Detect and bypass on pause/play transitions
        if (isPlayStateChange) {
          if (debugEnabled) {
            debugLog(
              `[IPC:${traceId}#${++seq}] Play state changed (${String(
                lastIsPlaying
              )} → ${String(validated.data.is_playing)}), bypassing throttle`
            )
          }
          bypassThrottle = true
        }

        // Update last play state
        lastIsPlaying = validated.data.is_playing

        // Clear track ID when transitioning to browsing
        if (isNowBrowsing) {
          lastTrackId = undefined
        }

        if (activity) {
          rpc.setActivity(activity, bypassThrottle)
        } else {
          // The other half of the contract in presence.ts: a null activity
          // means "show nothing", so the previous card has to come DOWN. Doing
          // nothing here is what would leave a paused track frozen on screen.
          rpc.clearActivity()
        }
      }
    } catch (error) {
      console.error('[IPC] Error handling presence update:', error)
    }
  })

  ipcMain.on('presence:clear', () => {
    if (rpc) {
      rpc.clearActivity()
    }
  })

  // The page takes the sign-in the browser handed back (app/deepLink.ts), once.
  // Only the main window's own page, on an allowed origin, and only while the
  // link is fresh; taking it clears it, so it is delivered exactly once.
  ipcMain.handle('auth:take-handoff', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return null
    if (!isOriginAllowed(event.senderFrame?.url, ALLOWED_ORIGINS)) return null
    const pending = pendingHandoff
    if (!pending) return null
    pendingHandoff = null
    if (Date.now() - pending.at > HANDOFF_MAX_AGE_MS) return null
    return { handoff: pending.link.handoff, state: pending.link.state }
  })

  // Full screen (app/fullscreen.ts): whether the window is in it, and the way
  // out, for the site's own "Exit full screen" button. Only the main window's
  // own page, on an allowed origin; anything else gets false.
  ipcMain.handle('window:is-full-screen', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false
    if (!isOriginAllowed(event.senderFrame?.url, ALLOWED_ORIGINS)) return false
    return mainWindow.isFullScreen()
  })

  ipcMain.handle('window:exit-full-screen', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false
    if (!isOriginAllowed(event.senderFrame?.url, ALLOWED_ORIGINS)) return false
    return fullScreenExit ? fullScreenExit.leave() : false
  })

  // Whether a text field on the page has the cursor (app/fullscreen.ts TYPING):
  // while it does, Esc is the field's, not the way out of full screen. The
  // preload says so on its own. Only the main window's own page, on an allowed
  // origin, as above; anything but the boolean true counts as false.
  ipcMain.on('window:typing', (event, typing: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return
    if (!isOriginAllowed(event.senderFrame?.url, ALLOWED_ORIGINS)) return
    fullScreenExit?.setTyping(typing === true)
  })

  // The window's buttons (app/titleBar.ts): the colours under them, 'dark' or
  // 'light', and the site's word that it is ready for the overlay. Only the
  // main window's own page, on an allowed origin; only those two words and the
  // protocol this app speaks. Anything else gets false and changes nothing.
  ipcMain.handle('window:title-bar-theme', (event, theme: unknown, protocol: unknown) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false
    if (!isOriginAllowed(event.senderFrame?.url, ALLOWED_ORIGINS)) return false
    return titleBar ? titleBar.setTheme(theme, protocol) : false
  })

  // Updates (app/updater.ts): the page may only ask what the state is, ask for
  // a check, and ask for the restart into a ready update. It hands nothing in:
  // no URL, no version, no file. Only the main window's own page, on an
  // allowed origin; anything else gets null or false.
  const isUpdateCaller = (event: Electron.IpcMainInvokeEvent): boolean =>
    !!mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    isOriginAllowed(event.senderFrame?.url, ALLOWED_ORIGINS)

  ipcMain.handle('update:get-state', (event) => (isUpdateCaller(event) && updater ? updater.getState() : null))

  ipcMain.handle('update:check', async (event) => (isUpdateCaller(event) && updater ? await updater.checkNow() : null))

  ipcMain.handle('update:restart', (event) => (isUpdateCaller(event) && updater ? updater.restartToUpdate() : false))

  // The taskbar preview's media buttons (app/thumbar.ts): what the site's
  // player shows, three booleans, or null when nothing is loaded. Only the
  // main window's own page, its top frame, on an allowed origin, the same
  // checks as the handlers above; anything that is not exactly a state
  // changes nothing.
  const isMediaCaller = (event: Electron.IpcMainEvent): boolean =>
    !!mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    !!event.senderFrame &&
    event.senderFrame.parent === null &&
    isOriginAllowed(event.senderFrame?.url, ALLOWED_ORIGINS)

  ipcMain.on(MEDIA_STATE, (event, value: unknown) => {
    try {
      if (!isMediaCaller(event)) return
      const state = parseMediaState(value)
      if (state === undefined) return
      thumbar?.setState(state)
    } catch (error) {
      console.error('[IPC] Error handling the player state for the taskbar buttons:', error)
    }
  })

  ipcMain.handle('presence:ping', () => {
    return {
      // Kept for compatibility with older web builds.
      origin: START_URL,
      hasDiscord: !!rpc && rpc.isReady(),

      allowedOrigins: ALLOWED_ORIGINS,
      discord: rpc
        ? rpc.getStatus()
        : { connected: false, reason: 'RPC not initialized — DISCORD_CLIENT_ID missing from the build' },
      bridge: { ...diagnostics },
      resources: collectResourceMetrics(),
      appVersion: app.getVersion(),
    }
  })

  // Which Discord builds are running right now, and which of them the listener
  // has presence switched on for. Read by the Privacy section of Settings.
  ipcMain.handle('presence:list-clients', () => {
    if (!rpc) {
      return {
        supported: false,
        reason: 'Rich Presence is not initialized — this build is missing DISCORD_CLIENT_ID',
        clients: [],
        prefs: {},
      }
    }
    return { supported: true, clients: rpc.listClients(), prefs: rpc.getPrefs() }
  })

  ipcMain.handle('presence:set-client-enabled', (_event, rawFlavor: unknown, rawEnabled: unknown) => {
    if (!rpc) return { ok: false, error: 'Rich Presence is not initialized' }
    if (!isFlavor(rawFlavor)) return { ok: false, error: 'Unknown Discord client' }
    if (typeof rawEnabled !== 'boolean') return { ok: false, error: 'Expected a boolean' }

    rpc.setFlavorEnabled(rawFlavor, rawEnabled)
    // Persist after applying, so a failed write cannot stop the card coming
    // down — the listener's immediate intent matters more than remembering it.
    saveFlavorPrefs(rpc.getPrefs())
    return { ok: true, clients: rpc.listClients(), prefs: rpc.getPrefs() }
  })

  ipcMain.handle('presence:clear-all-data', async () => {
    try {
      if (!mainWindow) {
        return { success: false, error: 'Window not available' }
      }

      await mainWindow.webContents.executeJavaScript(`
        try {
          localStorage.removeItem('rp_user');
          localStorage.removeItem('rp_sid');
        } catch (e) {
          console.error('Failed to clear localStorage:', e);
        }
      `)

      const session = mainWindow.webContents.session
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

      mainWindow.webContents.clearHistory()

      if (rpc) {
        rpc.clearActivity()
      }

      mainWindow.reload()

      new Notification({
        title: 'aura',
        body: 'All app data cleared'
      }).show()

      return { success: true }
    } catch (error: any) {
      console.error('[IPC] Error clearing data:', error)
      return { success: false, error: error.message }
    }
  })
}

// aura updating itself (app/updater.ts). Everything it trusts is fixed in
// app/updateCore.ts; this only hands it the app's facts and the two questions
// it may ask (one dialog per version per launch). In a try: an updater that
// cannot start must never stop the app from starting. (Line comments on
// purpose: the tests strip block comments with a regex, and the media URL
// pattern in createWindow would pair with a block comment's end down here.)
function startUpdater(): void {
  try {
    const ask = async (options: MessageBoxOptions): Promise<number> => {
      const window = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null
      const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
      return result.response
    }
    updater = new Updater({
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      // The only environment it reads: where an AppImage runs from, a portable
      // Windows copy, and the off switch.
      env: {
        APPIMAGE: process.env.APPIMAGE,
        PORTABLE_EXECUTABLE_FILE: process.env.PORTABLE_EXECUTABLE_FILE,
        AURA_DISABLE_UPDATES: process.env.AURA_DISABLE_UPDATES,
      },
      isPackaged: app.isPackaged,
      pid: process.pid,
      exePath: app.getPath('exe'),
      userDataDir: app.getPath('userData'),
      publicKeyPem: AURA_UPDATE_PUBLIC_KEY_PEM,
      system: {
        spawn: (file, args, options) => spawn(file, args, options),
        quit: () => app.quit(),
        relaunch: (options) => app.relaunch(options),
        openExternal: (url) => {
          void shell.openExternal(url)
        },
        run: runFile,
      },
      ui: {
        askToRestart: async (version) =>
          (await ask({
            type: 'info',
            title: 'aura',
            message: 'Update ready: restart to update',
            detail: `aura ${version} is downloaded. Restart aura to finish updating. If you quit instead, it updates as it closes.`,
            buttons: ['Restart to update', 'Later'],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
          })) === 0,
        askToDownload: async (version, reason) =>
          (await ask({
            type: 'info',
            title: 'aura',
            message: `aura ${version} is out`,
            detail: `This copy of aura can't update itself (${reason}). Download the new version from the release page.`,
            buttons: ['Open the download page', 'Later'],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
          })) === 0,
      },
    })
    updater.start()
  } catch (error) {
    updater = null
    console.error('[Update] The updater could not start; this launch will not update itself:', error)
  }
}

function initializeRPC(): void {
  const clientId = process.env.DISCORD_CLIENT_ID
  const hasClientId = !!clientId
  console.log(`[RPC] Environment loaded - DISCORD_CLIENT_ID present: ${hasClientId}`)

  if (!hasClientId) {
    console.warn(
      '[RPC] DISCORD_CLIENT_ID is not set. Discord Rich Presence will be disabled. ' +
        'Ensure a .env with DISCORD_CLIENT_ID is bundled or set in the environment.'
    )
    return
  }

  try {
    // One connection per running Discord build, rediscovered on an interval.
    // See app/rpcPool.ts for why a single connection only ever reached one.
    rpc = new DiscordRpcPool(clientId, loadFlavorPrefs())
    rpc.start()
  } catch (error) {
    console.warn('[RPC] Error creating Discord RPC pool:', error)
  }
}

// What the taskbar buttons' glyphs are drawn for (app/thumbar.ts): the
// taskbar's colours (white glyphs on a dark taskbar, as Spotify's; dark on a
// light one, where white would not show) and the screen's scale (the glyphs
// are drawn at Windows' own icon size for it). Windows only: elsewhere this
// reads nothing. The colours are Windows' own setting, read with reg.exe by
// its full path, because nativeTheme here always says dark (the window's
// frame is made dark on purpose, in createWindow). In a try: a taskbar that
// cannot be watched keeps white glyphs at the first scale.
function watchTaskbarForThumbar(): void {
  try {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
    taskbar = watchTaskbar({
      platform: process.platform,
      query: (args) =>
        new Promise<string>((resolve, reject) => {
          execFile(reg, [...args], { windowsHide: true, timeout: 5000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
        }),
      onThemeChange: (listener) => {
        nativeTheme.on('updated', listener)
      },
      onDisplayChange: (listener) => {
        screen.on('display-metrics-changed', (_event, _display, changedMetrics) => {
          if (changedMetrics.includes('scaleFactor')) listener()
        })
        screen.on('display-added', listener)
        screen.on('display-removed', listener)
      },
      changed: () => thumbar?.refresh(),
    })
  } catch (error) {
    console.error('[Main] Could not watch the taskbar for its media buttons; they keep their first look:', error)
  }
}

// macOS hands sign-in links over as Apple Events, to the running app (never a
// second instance), and to a starting one before 'ready': listen from the top.
app.on('open-url', (event, url) => {
  event.preventDefault()
  acceptDeepLink(url)
})

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  // Windows and Linux start a second copy with the link on its command line;
  // the lock makes it quit and hands its command line to this one.
  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
    acceptDeepLink(findDeepLinkInArgv(argv))
  })

  registerProtocolClient()
  // Started by a link (the app was not running): it is on this command line.
  acceptDeepLink(findDeepLinkInArgv(process.argv))

  app.whenReady().then(() => {
    createWindow()
    initializeRPC()
    setupIPC()
    startUpdater()
    watchTaskbarForThumbar()

    const liveUpdater = updater
    createTray(
      () => mainWindow,
      rpc,
      () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          createWindow()
          return
        }
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
      },
      liveUpdater
        ? {
            item: () => liveUpdater.trayItem(),
            act: (action) => liveUpdater.trayAction(action),
            subscribe: (listener) => liveUpdater.onChange(listener),
            diagnostics: () => liveUpdater.diagnostics(),
          }
        : undefined,
    )

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow()
      }
    })
  })

  // Closing the window quits, on every platform (the owner, 2026-11-12:
  // "clicking x it actually closes the app"). macOS used to keep the app
  // alive in the menu bar with no window, where it did nothing: the music
  // and the presence both live in the window. Quitting also clears the
  // Discord card (before-quit below) instead of leaving the last song on it.
  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('before-quit', () => {
    if (rpc) {
      rpc.clearActivity()
      rpc.destroy()
    }
  })

  // A ready update the person did not restart for goes in as aura closes
  // (app/updater.ts), without reopening it. Synchronous: it only starts the
  // helper or the installer, which wait for this process to exit.
  app.on('will-quit', () => {
    try {
      updater?.applyOnQuit()
    } catch (error) {
      console.error('[Update] Applying on quit failed:', error)
    }
  })
}
