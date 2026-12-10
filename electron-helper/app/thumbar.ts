// app/thumbar.ts
//
// Previous, Play/Pause and Next in the taskbar preview, on Windows (1.0.17).
//
// The owner, 2026-12-10, with a photo of Spotify's: "hovering over the app has
// the previous pause & skip buttons in the hover/preview window on windows like
// it does for spotify". Windows calls them the thumbnail toolbar: up to seven
// buttons under a window's preview when the pointer rests on its taskbar button
// (ITaskbarList3::ThumbBarAddButtons; in Electron, setThumbarButtons).
//
//  * Three buttons, as Spotify has them: Previous, Play or Pause, Next, with
//    the tooltips "Previous", "Play" / "Pause" and "Next".
//  * Only once the site has said what plays (window.unrlMedia.setState in the
//    preload, MEDIA_STATE here). A site build that never says it never gets
//    buttons that would do nothing. It says null when nothing is loaded, and the
//    buttons go.
//  * A press tells the page (MEDIA_COMMAND: 'previous', 'play', 'pause' or
//    'next'), which runs exactly what the keyboard's media keys run there.
//    Play/Pause sends what its tooltip says.
//  * Previous and Next are greyed out, Windows' own way, when the site says they
//    lead nowhere (it dims its own buttons then too).
//  * Gone with the page: a navigation or a reload (did-navigate), an error page
//    in its place (did-fail-load, not a load that was merely cancelled), its
//    renderer dying. The next page says again when it has something.
//  * Back after the window is hidden and shown (the tray icon does that).
//    Electron forgets the buttons when a window hides (NativeWindowViews::Hide
//    resets TaskbarHost's "added") and puts nothing back when it shows. They are
//    set again once Windows has made the window's taskbar button again,
//    SHOW_REAPPLY_MS after 'show', and never while the window is hidden: an add
//    made while there is no taskbar button fails, and Electron counts it as
//    done all the same, which would leave the buttons gone until the next hide.
//    After an Explorer restart Electron puts them back itself (TaskbarCreated →
//    RestoreThumbarButtons).
//
// The glyphs are drawn here, white like Spotify's (dark when the taskbar is
// light, where white would not show), at exactly the size Windows shows them.
// Electron makes each button's icon from the image's 1x bitmap alone
// (TaskbarHost::SetThumbarButtons: IconUtil::CreateHICONFromSkBitmap(
// button.icon.AsBitmap())), and Windows shows it at its small-icon size:
// 16 px at 100%, 16 × the scale above that (SM_CXSMICON, what WPF's
// TaskbarItemInfo sizes these icons to). A 16 px picture with 2x and 1.5x
// versions beside it would be stretched, and soft, at 125%, 150% and 200%. So
// the one bitmap is drawn at the screen's own size (20 px at 125%, 24 at 150%,
// 32 at 200%), every bar edge on a whole pixel, and drawn again when the scale
// or the taskbar's colours change.
//
// Everything here takes the window and Electron's pieces as arguments
// (tests/thumbar.test.js drives fakes). Anywhere but Windows nothing is
// touched at all.

/** page → main: what the player shows, `{ playing, canPrev, canNext }`, or null when nothing is loaded. */
export const MEDIA_STATE = 'media:state'
/** main → page: a button was pressed: 'previous', 'play', 'pause' or 'next'. */
export const MEDIA_COMMAND = 'media:command'

export type MediaCommand = 'previous' | 'play' | 'pause' | 'next'
export const MEDIA_COMMANDS: readonly MediaCommand[] = Object.freeze(['previous', 'play', 'pause', 'next'] as const)

export interface MediaState {
  /** The song is playing: the middle button is Pause (else Play). */
  playing: boolean
  /** Previous can be used now. */
  canPrev: boolean
  /** Next can be used now. */
  canNext: boolean
}

export type Glyph = 'previous' | 'play' | 'pause' | 'next'
/** The taskbar's own colours: Windows mode dark (the default on Windows 10) or light. */
export type TaskbarTheme = 'dark' | 'light'

/** How long after 'show' the buttons are set again: Windows makes the window's taskbar button again in between. */
export const SHOW_REAPPLY_MS = 500
/** did-fail-load's code for a load that was cancelled (net::ERR_ABORTED): the page is still there. */
const ERR_ABORTED = -3

export function isMediaCommand(value: unknown): value is MediaCommand {
  return typeof value === 'string' && (MEDIA_COMMANDS as readonly string[]).includes(value)
}

/**
 * What the page said: a state (three booleans, copied), null (nothing is loaded: no buttons), or undefined for
 * anything else, which changes nothing.
 */
export function parseMediaState(value: unknown): MediaState | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as { playing?: unknown; canPrev?: unknown; canNext?: unknown }
  if (typeof v.playing !== 'boolean' || typeof v.canPrev !== 'boolean' || typeof v.canNext !== 'boolean') return undefined
  return { playing: v.playing, canPrev: v.canPrev, canNext: v.canNext }
}

export interface ThumbarButtonSpec {
  glyph: Glyph
  tooltip: string
  command: MediaCommand
  enabled: boolean
}

/** The three buttons for a state, left to right. */
export function thumbarButtonsFor(state: MediaState): ThumbarButtonSpec[] {
  return [
    { glyph: 'previous', tooltip: 'Previous', command: 'previous', enabled: state.canPrev },
    state.playing
      ? { glyph: 'pause', tooltip: 'Pause', command: 'pause', enabled: true }
      : { glyph: 'play', tooltip: 'Play', command: 'play', enabled: true },
    { glyph: 'next', tooltip: 'Next', command: 'next', enabled: state.canNext },
  ]
}

/** Windows' small-icon size at a screen's scale, in pixels (SM_CXSMICON: 16 at 100%, 20 at 125%, 24 at 150%, 32 at 200%). */
export function thumbarIconSize(scaleFactor: number): number {
  const scale = typeof scaleFactor === 'number' && Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1
  return Math.min(96, Math.max(16, Math.round(16 * scale)))
}

// ---------------------------------------------------------------------------
// The glyphs.
// ---------------------------------------------------------------------------

type Point = readonly [number, number]
/** A convex polygon, in the bitmap's pixels (0 to size, y down). */
export type Shape = readonly Point[]

/**
 * The whole number nearest `value` that leaves the same room on both sides of `size`, so the length sits exactly
 * in the middle of the bitmap on whole pixels. A tie goes to the smaller.
 */
function centredLength(value: number, size: number): number {
  let n = Math.round(value)
  if ((size - n) % 2 !== 0) n += value > n ? 1 : -1
  return Math.max(1, n)
}

const rect = (x0: number, y0: number, x1: number, y1: number): Shape => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
]

/**
 * The glyph's shapes at a size. Spotify's proportions: 12 of every 16 pixels tall, pause bars as wide as the gap
 * between them, a play triangle a pixel right of the middle (its weight sits left), previous and next a bar with
 * an equilateral triangle whose point runs into it. Every bar edge and every triangle's flat side is on a whole
 * pixel, so they are sharp; only the slanted edges are smoothed.
 */
export function glyphShapes(glyph: Glyph, size: number): Shape[] {
  const u = size / 16
  const height = centredLength(12 * u, size)
  const top = (size - height) / 2
  const bottom = top + height
  const middle = size / 2
  switch (glyph) {
    case 'pause': {
      const bar = Math.max(2, Math.round(4 * u))
      const gap = centredLength(4 * u, size)
      const left = (size - (2 * bar + gap)) / 2
      return [rect(left, top, left + bar, bottom), rect(left + bar + gap, top, left + 2 * bar + gap, bottom)]
    }
    case 'play': {
      const width = Math.round(height * 0.86)
      const left = Math.round((size - width) / 2 + u)
      return [
        [
          [left, top],
          [left + width, middle],
          [left, bottom],
        ],
      ]
    }
    case 'previous':
    case 'next': {
      // As wide as it is tall (Spotify's square), centred like the height.
      const width = height
      const left = (size - width) / 2
      const bar = Math.max(2, Math.round(height * 0.22))
      const base = left + width
      const previous: Shape[] = [
        rect(left, top, left + bar, bottom),
        [
          [base, top],
          [base, bottom],
          [base - height * 0.866, middle],
        ],
      ]
      if (glyph === 'previous') return previous
      // Next is Previous the other way round.
      return previous.map((shape) => shape.map(([x, y]) => [size - x, y] as Point))
    }
  }
}

function insideConvex(shape: Shape, x: number, y: number): boolean {
  let sign = 0
  for (let i = 0; i < shape.length; i++) {
    const [ax, ay] = shape[i]
    const [bx, by] = shape[(i + 1) % shape.length]
    const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax)
    if (cross === 0) continue
    const side = cross > 0 ? 1 : -1
    if (sign === 0) sign = side
    else if (side !== sign) return false
  }
  return true
}

/** Samples per pixel along each side: 256 levels of cover for the slanted edges. */
const SAMPLES = 16
/** The glyphs' colour on a dark taskbar (Spotify's white) and on a light one (Windows' own dark ink). */
const INK: Record<TaskbarTheme, readonly [number, number, number]> = { dark: [255, 255, 255], light: [28, 28, 28] }

/**
 * The glyph as Electron's createFromBitmap takes it: size × size pixels, 4 bytes each, premultiplied by their alpha
 * (Electron makes a premultiplied N32 bitmap of it). The colours are greys, the same in BGRA and RGBA order.
 */
export function drawGlyph(glyph: Glyph, size: number, theme: TaskbarTheme): Buffer {
  const shapes = glyphShapes(glyph, size)
  const [r, g, b] = INK[theme === 'light' ? 'light' : 'dark']
  const pixels = Buffer.alloc(size * size * 4)
  let minX = size
  let minY = size
  let maxX = 0
  let maxY = 0
  for (const shape of shapes) {
    for (const [x, y] of shape) {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  const x0 = Math.max(0, Math.floor(minX))
  const y0 = Math.max(0, Math.floor(minY))
  const x1 = Math.min(size, Math.ceil(maxX))
  const y1 = Math.min(size, Math.ceil(maxY))
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      let hits = 0
      for (let sy = 0; sy < SAMPLES; sy++) {
        const y = py + (sy + 0.5) / SAMPLES
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = px + (sx + 0.5) / SAMPLES
          for (const shape of shapes) {
            if (insideConvex(shape, x, y)) {
              hits++
              break
            }
          }
        }
      }
      if (hits === 0) continue
      const alpha = Math.round((hits * 255) / (SAMPLES * SAMPLES))
      const i = (py * size + px) * 4
      pixels[i] = Math.round((b * alpha) / 255)
      pixels[i + 1] = Math.round((g * alpha) / 255)
      pixels[i + 2] = Math.round((r * alpha) / 255)
      pixels[i + 3] = alpha
    }
  }
  return pixels
}

// ---------------------------------------------------------------------------
// One window's buttons.
// ---------------------------------------------------------------------------

/** One button as BrowserWindow.setThumbarButtons takes it (Electron's ThumbarButton; Icon is a NativeImage there). */
export interface ThumbarButtonLike<Icon = unknown> {
  tooltip?: string
  icon: Icon
  click: () => void
  flags?: string[]
}

/** The parts of a BrowserWindow this uses (tests/thumbar.test.js drives a fake one). */
export interface ThumbarWindow<Icon = unknown> {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
  setThumbarButtons(buttons: ThumbarButtonLike<Icon>[]): boolean
  on(event: 'show' | 'hide', listener: () => void): unknown
  webContents: {
    isDestroyed(): boolean
    send(channel: string, ...args: unknown[]): void
    on(event: 'did-navigate' | 'render-process-gone', listener: () => void): unknown
    on(
      event: 'did-fail-load',
      listener: (event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void,
    ): unknown
  }
}

export interface ThumbarDeps<Icon = unknown> {
  platform: string
  /** A bitmap as an icon: nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 1 }). */
  makeIcon(pixels: Buffer, size: number): Icon
  /** The scale of the screen the taskbar is on (the primary one). */
  scaleFactor(): number
  /** The taskbar's colours now (watchTaskbar). */
  taskbarTheme(): TaskbarTheme
  setTimer?(callback: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
  warn?(message: string, error?: unknown): void
}

export interface Thumbar {
  /** What the site's player says now: the buttons for it, or none (null). */
  setState(state: MediaState | null): void
  /** Draws them again if the screen's scale or the taskbar's colours changed. */
  refresh(): void
  /** The window is gone. */
  dispose(): void
  /** The state the buttons show (or will show once the window is back on screen). */
  state(): MediaState | null
}

const NOTHING: Thumbar = Object.freeze({
  setState() {},
  refresh() {},
  dispose() {},
  state: () => null,
})

/** The window's media buttons: none until the site says what plays. Anywhere but Windows, nothing at all. */
export function attachThumbar<Icon>(win: ThumbarWindow<Icon>, deps: ThumbarDeps<Icon>): Thumbar {
  if (deps.platform !== 'win32') return NOTHING

  const setTimer = deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const warned = new Set<string>()
  const warn = (message: string, error?: unknown): void => {
    if (warned.has(message)) return
    warned.add(message)
    if (deps.warn) deps.warn(message, error)
    else console.warn(message, error ?? '')
  }

  let current: MediaState | null = null
  // What Windows shows now: the key of the buttons last set, 'none' after a clear, null when unknown.
  let applied: string | null = null
  // Buttons were set since the window's taskbar button was made: only then is there anything to take down.
  let added = false
  // Hidden (win.hide(): the tray icon), so the window has no taskbar button, from 'hide' until 'show'. Never
  // because it is minimized: a minimized window keeps its button and its preview, and the buttons there must
  // follow the player (Electron's isVisible() is false for a minimized window on Windows, so it cannot say this).
  let hidden = ((): boolean => {
    try {
      return !win.isVisible() && !win.isMinimized()
    } catch {
      return false
    }
  })()
  // Between 'show' and the moment the taskbar button is surely back.
  let settling = false
  let timer: unknown = null
  let disposed = false
  const icons = new Map<string, Icon>()

  const scale = (): number => {
    try {
      return deps.scaleFactor()
    } catch {
      return 1
    }
  }
  const theme = (): TaskbarTheme => {
    try {
      return deps.taskbarTheme() === 'light' ? 'light' : 'dark'
    } catch {
      return 'dark'
    }
  }
  const iconFor = (glyph: Glyph, size: number, colours: TaskbarTheme): Icon => {
    const key = `${glyph}:${size}:${colours}`
    if (icons.has(key)) return icons.get(key) as Icon
    const icon = deps.makeIcon(drawGlyph(glyph, size, colours), size)
    icons.set(key, icon)
    return icon
  }
  const send = (command: MediaCommand): void => {
    if (disposed || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(MEDIA_COMMAND, command)
  }

  const apply = (): void => {
    if (disposed || settling || hidden || win.isDestroyed()) return
    const size = thumbarIconSize(scale())
    const colours = theme()
    const key = current ? `${current.playing}|${current.canPrev}|${current.canNext}|${size}|${colours}` : 'none'
    if (key === applied) return
    if (!current && !added) {
      applied = 'none'
      return
    }
    try {
      const state = current
      const buttons: ThumbarButtonLike<Icon>[] = state
        ? thumbarButtonsFor(state).map((spec) => ({
            tooltip: spec.tooltip,
            icon: iconFor(spec.glyph, size, colours),
            click: () => send(spec.command),
            ...(spec.enabled ? {} : { flags: ['disabled'] }),
          }))
        : []
      const ok = win.setThumbarButtons(buttons)
      if (state) added = true
      applied = ok ? key : null
      if (!ok) warn('[Thumbar] Windows did not take the taskbar buttons')
    } catch (error) {
      applied = null
      warn('[Thumbar] Could not set the taskbar buttons:', error)
    }
  }

  const clear = (): void => {
    if (disposed) return
    current = null
    apply()
  }

  win.on('hide', () => {
    if (disposed) return
    // The taskbar button goes with the window, and its buttons with it (Electron forgets them too).
    if (timer !== null) clearTimer(timer)
    timer = null
    hidden = true
    settling = false
    added = false
    applied = null
  })
  win.on('show', () => {
    if (disposed) return
    hidden = false
    applied = null
    settling = true
    if (timer !== null) clearTimer(timer)
    timer = setTimer(() => {
      timer = null
      settling = false
      apply()
    }, SHOW_REAPPLY_MS)
  })
  win.webContents.on('did-navigate', clear)
  win.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
    if (isMainFrame && errorCode !== ERR_ABORTED) clear()
  })
  win.webContents.on('render-process-gone', clear)

  return {
    setState(state) {
      if (disposed) return
      current = state ? { playing: state.playing, canPrev: state.canPrev, canNext: state.canNext } : null
      apply()
    },
    refresh() {
      apply()
    },
    dispose() {
      disposed = true
      if (timer !== null) clearTimer(timer)
      timer = null
    },
    state: () => (current ? { ...current } : null),
  }
}

// ---------------------------------------------------------------------------
// The taskbar's colours and the screen's scale.
// ---------------------------------------------------------------------------

/** Where Windows keeps its mode: SystemUsesLightTheme is the taskbar's (AppsUseLightTheme is the apps'). */
export const PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'
export const TASKBAR_THEME_QUERY: readonly string[] = Object.freeze(['query', PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'])

/**
 * `reg query` output → the taskbar's colours. Light only on Windows' own word (SystemUsesLightTheme = 1);
 * anything else (no value: Windows 10 before 1903, whose taskbar is always dark; an error) is dark.
 */
export function parseTaskbarTheme(output: string | null | undefined): TaskbarTheme {
  const match = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(typeof output === 'string' ? output : '')
  return match && parseInt(match[1], 16) !== 0 ? 'light' : 'dark'
}

export interface TaskbarWatchDeps {
  platform: string
  /** Runs reg.exe with these arguments and resolves with what it printed (rejects when it fails). */
  query(args: readonly string[]): Promise<string>
  /** Windows' colours may have changed (nativeTheme 'updated'). */
  onThemeChange(listener: () => void): void
  /** A screen's scale changed, or a screen came or went. */
  onDisplayChange(listener: () => void): void
  /** Something the buttons are drawn from changed: draw them again. */
  changed(): void
}

export interface TaskbarWatch {
  theme(): TaskbarTheme
}

/** Keeps the taskbar's colours (read now, and again when Windows' theme changes) and redraws on a scale change. */
export function watchTaskbar(deps: TaskbarWatchDeps): TaskbarWatch {
  let theme: TaskbarTheme = 'dark'
  if (deps.platform !== 'win32') return { theme: () => theme }
  let reading = false
  let again = false
  const read = (): void => {
    if (reading) {
      again = true
      return
    }
    reading = true
    let asked: Promise<string>
    try {
      asked = deps.query(TASKBAR_THEME_QUERY)
    } catch (error) {
      asked = Promise.reject(error)
    }
    asked
      .then(
        (output) => parseTaskbarTheme(output),
        () => 'dark' as const,
      )
      .then((next) => {
        reading = false
        if (next !== theme) {
          theme = next
          deps.changed()
        }
        if (again) {
          again = false
          read()
        }
      })
      .catch(() => {
        reading = false
      })
  }
  deps.onThemeChange(read)
  deps.onDisplayChange(() => deps.changed())
  read()
  return { theme: () => theme }
}
