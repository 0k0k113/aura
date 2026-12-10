// tests/thumbar.test.js
//
// Previous, Play/Pause and Next in the taskbar preview on Windows (app/thumbar.ts, 1.0.17). The owner, 2026-12-10,
// with a photo of Spotify's: "hovering over the app has the previous pause & skip buttons in the hover/preview
// window on windows like it does for spotify". Pinned here: the page's word and the buttons it gives, the glyphs
// (Windows' own icon size for the screen's scale, every bar edge on a whole pixel), one window's buttons through a
// fake BrowserWindow (none until the site says, gone with the page, back after a hide and show, never set while
// hidden), the taskbar's colours, the preload's window.unrlMedia, and main's handler, run.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const {
  MEDIA_STATE,
  MEDIA_COMMAND,
  MEDIA_COMMANDS,
  SHOW_REAPPLY_MS,
  PERSONALIZE_KEY,
  TASKBAR_THEME_QUERY,
  isMediaCommand,
  parseMediaState,
  thumbarButtonsFor,
  thumbarIconSize,
  glyphShapes,
  drawGlyph,
  attachThumbar,
  parseTaskbarTheme,
  watchTaskbar,
} = require('../dist/thumbar')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
/** A TS file without its comments, so a match is code and not a sentence about it. */
const code = (p) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const PLAYING = { playing: true, canPrev: true, canNext: true }
const PAUSED = { playing: false, canPrev: true, canNext: true }
const GLYPHS = ['previous', 'play', 'pause', 'next']
const SCALES = [1, 1.25, 1.5, 1.75, 2, 2.5, 3]

// ---------------------------------------------------------------------------
// The page's word, and the buttons it gives.
// ---------------------------------------------------------------------------

test('the channels, and the four commands', () => {
  assert.equal(MEDIA_STATE, 'media:state')
  assert.equal(MEDIA_COMMAND, 'media:command')
  assert.deepEqual([...MEDIA_COMMANDS], ['previous', 'play', 'pause', 'next'])
  for (const c of MEDIA_COMMANDS) assert.equal(isMediaCommand(c), true, c)
  for (const c of ['Previous', 'toggle', 'stop', 'seek', '', null, undefined, 1, {}, ['next']]) assert.equal(isMediaCommand(c), false, String(c))
})

test('a state is three booleans, copied; null is "nothing loaded"; anything else is nothing', () => {
  assert.deepEqual(parseMediaState(PLAYING), PLAYING)
  assert.deepEqual(parseMediaState({ playing: false, canPrev: false, canNext: true }), { playing: false, canPrev: false, canNext: true })
  // Only the three: nothing else the page put in travels on.
  assert.deepEqual(parseMediaState({ ...PAUSED, url: 'https://evil.example', __proto__: { x: 1 } }), PAUSED)
  const copied = parseMediaState(PLAYING)
  assert.notEqual(copied, PLAYING)
  assert.equal(parseMediaState(null), null)
  for (const bad of [
    undefined,
    true,
    'playing',
    1,
    [],
    [true, true, true],
    {},
    { playing: true },
    { playing: true, canPrev: true },
    { playing: 'true', canPrev: true, canNext: true },
    { playing: 1, canPrev: true, canNext: true },
    { playing: true, canPrev: null, canNext: true },
    { playing: true, canPrev: true, canNext: undefined },
  ]) {
    assert.equal(parseMediaState(bad), undefined, JSON.stringify(bad))
  }
})

test("Spotify's three: Previous, Pause while playing (Play while paused), Next", () => {
  const playing = thumbarButtonsFor(PLAYING)
  assert.deepEqual(
    playing.map((b) => [b.glyph, b.tooltip, b.command, b.enabled]),
    [
      ['previous', 'Previous', 'previous', true],
      ['pause', 'Pause', 'pause', true],
      ['next', 'Next', 'next', true],
    ],
  )
  const paused = thumbarButtonsFor(PAUSED)
  assert.deepEqual(paused[1], { glyph: 'play', tooltip: 'Play', command: 'play', enabled: true })
})

test('Previous and Next are off when the site says they lead nowhere; Play/Pause never is', () => {
  for (const playing of [true, false]) {
    for (const canPrev of [true, false]) {
      for (const canNext of [true, false]) {
        const [prev, middle, next] = thumbarButtonsFor({ playing, canPrev, canNext })
        assert.equal(prev.enabled, canPrev)
        assert.equal(next.enabled, canNext)
        assert.equal(middle.enabled, true)
      }
    }
  }
})

// ---------------------------------------------------------------------------
// The glyphs.
// ---------------------------------------------------------------------------

test("each scale gets Windows' own small-icon size (SM_CXSMICON): 16 at 100%, 20, 24, 28, 32 at 200%", () => {
  assert.deepEqual(
    SCALES.map(thumbarIconSize),
    [16, 20, 24, 28, 32, 40, 48],
  )
  assert.equal(thumbarIconSize(1.1), 18)
  // Nothing sensible: 100%. Never smaller than 16 or absurdly large.
  for (const bad of [NaN, 0, -1, undefined, null, '2', Infinity]) assert.equal(thumbarIconSize(bad), 16, String(bad))
  assert.equal(thumbarIconSize(0.5), 16)
  assert.equal(thumbarIconSize(10), 96)
})

/** The glyph's alpha at (x, y). */
const alphaAt = (pixels, size, x, y) => pixels[(y * size + x) * 4 + 3]

test('a bitmap is size × size, 4 bytes a pixel, premultiplied grey (the same in BGRA and RGBA)', () => {
  for (const scale of SCALES) {
    const size = thumbarIconSize(scale)
    for (const glyph of GLYPHS) {
      for (const theme of ['dark', 'light']) {
        const px = drawGlyph(glyph, size, theme)
        assert.equal(px.length, size * size * 4, `${glyph} ${size}`)
        let opaque = 0
        for (let i = 0; i < px.length; i += 4) {
          assert.equal(px[i], px[i + 1], `${glyph} ${size} grey`)
          assert.equal(px[i + 1], px[i + 2], `${glyph} ${size} grey`)
          assert.ok(px[i] <= px[i + 3], `${glyph} ${size} premultiplied: colour never above alpha`)
          if (px[i + 3] === 255) opaque++
        }
        assert.ok(opaque > size, `${glyph} ${size} ${theme} draws something solid`)
      }
    }
  }
})

test('white on a dark taskbar (as Spotify), dark ink on a light one', () => {
  const dark = drawGlyph('pause', 16, 'dark')
  const light = drawGlyph('pause', 16, 'light')
  const solid = (px) => {
    for (let i = 0; i < px.length; i += 4) if (px[i + 3] === 255) return px[i]
    return -1
  }
  assert.equal(solid(dark), 255)
  assert.equal(solid(light), 28)
  // Anything that is not 'light' is the dark taskbar's white.
  assert.deepEqual(drawGlyph('play', 20, 'nonsense'), drawGlyph('play', 20, 'dark'))
})

test('crisp: the pause bars are whole pixels at every size (every pixel fully on or fully off)', () => {
  for (const scale of SCALES) {
    const size = thumbarIconSize(scale)
    const px = drawGlyph('pause', size, 'dark')
    for (let i = 3; i < px.length; i += 4) assert.ok(px[i] === 0 || px[i] === 255, `pause ${size}: alpha ${px[i]}`)
  }
})

test("crisp: Previous's and Next's bars, and the flat sides of every triangle, are on whole pixels", () => {
  for (const scale of SCALES) {
    const size = thumbarIconSize(scale)
    for (const glyph of GLYPHS) {
      for (const shape of glyphShapes(glyph, size)) {
        // Every vertical or horizontal edge of a shape sits on a whole pixel.
        for (let i = 0; i < shape.length; i++) {
          const [ax, ay] = shape[i]
          const [bx, by] = shape[(i + 1) % shape.length]
          if (ax === bx) assert.ok(Number.isInteger(ax), `${glyph} ${size}: vertical edge at x ${ax}`)
          if (ay === by) assert.ok(Number.isInteger(ay), `${glyph} ${size}: horizontal edge at y ${ay}`)
        }
      }
    }
    // The bar of Previous: its columns are fully on between top and bottom, fully off above and below.
    const [bar] = glyphShapes('previous', size)
    const [left, top] = bar[0]
    const [right, bottom] = bar[2]
    const px = drawGlyph('previous', size, 'dark')
    for (let x = left; x < right; x++) {
      for (let y = 0; y < size; y++) {
        const expected = y >= top && y < bottom ? 255 : 0
        assert.equal(alphaAt(px, size, x, y), expected, `previous ${size}: bar pixel ${x},${y}`)
      }
    }
    // Nothing left of the play triangle's flat side.
    const [[[playLeft]]] = glyphShapes('play', size)
    assert.ok(Number.isInteger(playLeft), `play ${size}: flat side at ${playLeft}`)
    const play = drawGlyph('play', size, 'dark')
    for (let y = 0; y < size; y++) for (let x = 0; x < playLeft; x++) assert.equal(alphaAt(play, size, x, y), 0, `play ${size}: ${x},${y}`)
    assert.equal(alphaAt(play, size, playLeft, size / 2), 255, `play ${size}: its flat side is solid`)
  }
})

test('centred: every glyph is the same top and bottom, pause is the same left and right, Next is Previous mirrored', () => {
  for (const scale of SCALES) {
    const size = thumbarIconSize(scale)
    const px = Object.fromEntries(GLYPHS.map((g) => [g, drawGlyph(g, size, 'dark')]))
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        for (const g of GLYPHS) assert.equal(alphaAt(px[g], size, x, y), alphaAt(px[g], size, x, size - 1 - y), `${g} ${size} vertical ${x},${y}`)
        assert.equal(alphaAt(px.pause, size, x, y), alphaAt(px.pause, size, size - 1 - x, y), `pause ${size} horizontal ${x},${y}`)
        assert.equal(alphaAt(px.next, size, x, y), alphaAt(px.previous, size, size - 1 - x, y), `next ${size} mirrors previous ${x},${y}`)
      }
    }
  }
})

test('12 of every 16 pixels tall, as at 16 px: rows 2 to 13 drawn, the two at each edge empty', () => {
  for (const glyph of GLYPHS) {
    const px = drawGlyph(glyph, 16, 'dark')
    const rowHas = (y) => Array.from({ length: 16 }, (_, x) => alphaAt(px, 16, x, y)).some((a) => a > 0)
    for (const y of [0, 1, 14, 15]) assert.equal(rowHas(y), false, `${glyph} row ${y}`)
    for (let y = 2; y < 14; y++) assert.equal(rowHas(y), true, `${glyph} row ${y}`)
  }
})

// ---------------------------------------------------------------------------
// One window: a fake BrowserWindow, driven the way Electron drives it.
// ---------------------------------------------------------------------------

function fakeWindow({ visible = true, minimized = false } = {}) {
  const listeners = {}
  const contentsListeners = {}
  const calls = { buttons: [], sent: [] }
  const win = {
    destroyed: false,
    // As Electron says them on Windows: isVisible() is false for a minimized window.
    visible: visible && !minimized,
    minimized,
    accept: true,
    throws: false,
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    isMinimized: () => win.minimized,
    setThumbarButtons(buttons) {
      if (win.throws) throw new Error('Error processing argument at index 0')
      calls.buttons.push(buttons)
      return win.accept
    },
    on(event, listener) {
      ;(listeners[event] ||= []).push(listener)
      return win
    },
    webContents: {
      destroyed: false,
      isDestroyed: () => win.webContents.destroyed,
      send: (channel, ...args) => calls.sent.push([channel, ...args]),
      on(event, listener) {
        ;(contentsListeners[event] ||= []).push(listener)
        return win.webContents
      },
    },
  }
  const emit = (event, ...args) => (listeners[event] || []).forEach((l) => l(...args))
  const emitContents = (event, ...args) => (contentsListeners[event] || []).forEach((l) => l(...args))
  /** The tooltips of the last buttons set ([] after a clear). */
  const shown = () => (calls.buttons.length ? calls.buttons[calls.buttons.length - 1].map((b) => b.tooltip) : null)
  const last = () => calls.buttons[calls.buttons.length - 1]
  return { win, calls, emit, emitContents, listeners, contentsListeners, shown, last }
}

function fakeDeps(overrides = {}) {
  const timers = []
  const made = []
  const warnings = []
  const deps = {
    platform: 'win32',
    makeIcon: (pixels, size) => {
      const icon = { pixels, size }
      made.push(icon)
      return icon
    },
    scale: 1,
    theme: 'dark',
    scaleFactor: () => deps.scale,
    taskbarTheme: () => deps.theme,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer: (t) => {
      t.cleared = true
    },
    warn: (message) => warnings.push(message),
    ...overrides,
  }
  /** Runs the timers that are due (all of them: the only one is SHOW_REAPPLY_MS). */
  const elapse = () => {
    for (const t of timers.splice(0)) if (!t.cleared) t.fn()
  }
  return { deps, timers, made, warnings, elapse }
}

test('anywhere but Windows: nothing is listened to and nothing is ever set', () => {
  for (const platform of ['darwin', 'linux']) {
    const f = fakeWindow()
    const d = fakeDeps({ platform })
    const t = attachThumbar(f.win, d.deps)
    t.setState(PLAYING)
    t.refresh()
    assert.deepEqual(f.listeners, {})
    assert.deepEqual(f.contentsListeners, {})
    assert.deepEqual(f.calls.buttons, [])
    assert.equal(t.state(), null)
    t.dispose()
  }
})

test('no buttons until the site says what plays; then Previous, Pause, Next', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  assert.deepEqual(f.calls.buttons, [])
  t.setState(PLAYING)
  assert.equal(f.calls.buttons.length, 1)
  assert.deepEqual(f.shown(), ['Previous', 'Pause', 'Next'])
  for (const button of f.last()) {
    assert.equal(button.flags, undefined, 'enabled is the default')
    assert.equal(typeof button.click, 'function')
    assert.equal(button.icon.size, 16)
    assert.equal(button.icon.pixels.length, 16 * 16 * 4)
  }
  assert.deepEqual(t.state(), PLAYING)
})

test('each press sends its word to the page, and Play/Pause sends what its tooltip says', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  for (const button of f.last()) button.click()
  assert.deepEqual(f.calls.sent, [
    [MEDIA_COMMAND, 'previous'],
    [MEDIA_COMMAND, 'pause'],
    [MEDIA_COMMAND, 'next'],
  ])
  t.setState(PAUSED)
  assert.deepEqual(f.shown(), ['Previous', 'Play', 'Next'])
  f.last()[1].click()
  assert.deepEqual(f.calls.sent.at(-1), [MEDIA_COMMAND, 'play'])
})

test('Previous and Next greyed out (Windows\' own disabled look) when the site says so', () => {
  const f = fakeWindow()
  const t = attachThumbar(f.win, fakeDeps().deps)
  t.setState({ playing: true, canPrev: false, canNext: true })
  assert.deepEqual(f.last().map((b) => b.flags), [['disabled'], undefined, undefined])
  t.setState({ playing: false, canPrev: true, canNext: false })
  assert.deepEqual(f.last().map((b) => b.flags), [undefined, undefined, ['disabled']])
})

test('the same state again sets nothing (no flicker, no work on every tick)', () => {
  const f = fakeWindow()
  const t = attachThumbar(f.win, fakeDeps().deps)
  t.setState(PLAYING)
  t.setState({ ...PLAYING })
  t.refresh()
  assert.equal(f.calls.buttons.length, 1)
  t.setState(PAUSED)
  t.setState(PAUSED)
  assert.equal(f.calls.buttons.length, 2)
})

test('icons are drawn once per glyph, size and colours', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  for (let i = 0; i < 5; i++) {
    t.setState(PLAYING)
    t.setState(PAUSED)
  }
  assert.deepEqual(d.made.map((icon) => icon.size), [16, 16, 16, 16], 'previous, pause, next, play')
})

test('null (nothing loaded) takes them down once; before any buttons it sets nothing at all', () => {
  const f = fakeWindow()
  const t = attachThumbar(f.win, fakeDeps().deps)
  t.setState(null)
  assert.deepEqual(f.calls.buttons, [], 'never shown: nothing to take down')
  t.setState(PLAYING)
  t.setState(null)
  assert.deepEqual(f.shown(), [])
  t.setState(null)
  assert.equal(f.calls.buttons.length, 2)
  assert.equal(t.state(), null)
  t.setState(PAUSED)
  assert.deepEqual(f.shown(), ['Previous', 'Play', 'Next'])
})

test('gone with the page: a navigation or reload, an error page, the renderer gone', () => {
  const cases = [
    ['did-navigate', []],
    ['did-fail-load', [{}, -106, 'ERR_INTERNET_DISCONNECTED', 'https://unreleased.world/', true]],
    ['render-process-gone', [{}, { reason: 'crashed' }]],
  ]
  for (const [event, args] of cases) {
    const f = fakeWindow()
    const t = attachThumbar(f.win, fakeDeps().deps)
    t.setState(PLAYING)
    f.emitContents(event, ...args)
    assert.deepEqual(f.shown(), [], event)
    assert.equal(t.state(), null, event)
  }
})

test("a load that was only cancelled, or a frame's failure, leaves them (the page is still there)", () => {
  const f = fakeWindow()
  const t = attachThumbar(f.win, fakeDeps().deps)
  t.setState(PLAYING)
  f.emitContents('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://unreleased.world/', true)
  f.emitContents('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://www.youtube.com/embed/x', false)
  assert.equal(f.calls.buttons.length, 1)
  assert.deepEqual(t.state(), PLAYING)
})

test('never set while the window is hidden; shown again, set once Windows has its taskbar button back', () => {
  const f = fakeWindow({ visible: false })
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  t.setState(PAUSED)
  assert.deepEqual(f.calls.buttons, [], 'hidden: no taskbar button to put them on')
  f.win.visible = true
  f.emit('show')
  assert.deepEqual(f.calls.buttons, [], 'not at once: the taskbar button is still being made')
  assert.equal(d.timers.length, 1)
  assert.equal(d.timers[0].ms, SHOW_REAPPLY_MS)
  t.setState(PLAYING)
  assert.deepEqual(f.calls.buttons, [], 'nor on a change in between')
  d.elapse()
  assert.equal(f.calls.buttons.length, 1)
  assert.deepEqual(f.shown(), ['Previous', 'Pause', 'Next'], 'the latest state')
})

test('minimized, the buttons keep following the player (the taskbar button stays; isVisible() says false then)', () => {
  // Minimized after the first state: a press of Pause there must turn the button into Play at once.
  const f = fakeWindow()
  const t = attachThumbar(f.win, fakeDeps().deps)
  t.setState(PLAYING)
  f.win.visible = false
  f.win.minimized = true
  f.emit('minimize')
  f.last()[1].click()
  t.setState(PAUSED)
  assert.deepEqual(f.shown(), ['Previous', 'Play', 'Next'])
  assert.equal(f.calls.buttons.length, 2)
  // And a window that starts minimized is not taken for hidden.
  const g = fakeWindow({ minimized: true })
  const u = attachThumbar(g.win, fakeDeps().deps)
  u.setState(PLAYING)
  assert.deepEqual(g.shown(), ['Previous', 'Pause', 'Next'])
})

test('hidden and shown with nothing changed: the same buttons again (Electron forgot them on hide)', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  f.win.visible = false
  f.emit('hide')
  f.win.visible = true
  f.emit('show')
  d.elapse()
  assert.equal(f.calls.buttons.length, 2)
  assert.deepEqual(f.shown(), ['Previous', 'Pause', 'Next'])
})

test('a hide during the wait cancels it; nothing is set for a window that went away again', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  f.emit('show')
  f.win.visible = false
  f.emit('hide')
  assert.equal(d.timers[0].cleared, true)
  d.elapse()
  assert.equal(f.calls.buttons.length, 1)
})

test('after a hide, nothing loaded means nothing to take down when it is shown again', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  f.win.visible = false
  f.emit('hide')
  t.setState(null)
  f.win.visible = true
  f.emit('show')
  d.elapse()
  assert.equal(f.calls.buttons.length, 1, 'the new taskbar button has no buttons to clear')
})

test("a refused set is tried again on the next change; Electron's throw is caught and said once", () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  f.win.accept = false
  t.setState(PLAYING)
  t.setState(PLAYING)
  assert.equal(f.calls.buttons.length, 2, 'refused: not counted as shown')
  f.win.accept = true
  t.refresh()
  t.refresh()
  assert.equal(f.calls.buttons.length, 3)
  f.win.throws = true
  assert.doesNotThrow(() => t.setState(PAUSED))
  assert.doesNotThrow(() => t.setState(PLAYING))
  assert.equal(d.warnings.filter((w) => w.startsWith('[Thumbar] Could not')).length, 1)
  f.win.throws = false
  t.refresh()
  assert.deepEqual(f.shown(), ['Previous', 'Pause', 'Next'])
})

test("the screen's scale: glyphs at Windows' icon size for it, drawn again when it changes", () => {
  const f = fakeWindow()
  const d = fakeDeps()
  d.deps.scale = 1.5
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  assert.deepEqual(f.last().map((b) => b.icon.size), [24, 24, 24])
  d.deps.scale = 2
  t.refresh()
  assert.deepEqual(f.last().map((b) => b.icon.size), [32, 32, 32])
  t.refresh()
  assert.equal(f.calls.buttons.length, 2)
  // A scale that cannot be read: 100%.
  d.deps.scaleFactor = () => {
    throw new Error('no display')
  }
  t.refresh()
  assert.deepEqual(f.last().map((b) => b.icon.size), [16, 16, 16])
})

test('the taskbar going light redraws the glyphs in dark ink, and back', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  const solid = (icon) => {
    for (let i = 0; i < icon.pixels.length; i += 4) if (icon.pixels[i + 3] === 255) return icon.pixels[i]
    return -1
  }
  assert.equal(solid(f.last()[1].icon), 255)
  d.deps.theme = 'light'
  t.refresh()
  assert.equal(solid(f.last()[1].icon), 28)
  d.deps.theme = 'dark'
  t.refresh()
  assert.equal(solid(f.last()[1].icon), 255)
  assert.equal(f.calls.buttons.length, 3)
})

test('a destroyed window or page: nothing set, nothing sent; after dispose, nothing at all', () => {
  const f = fakeWindow()
  const d = fakeDeps()
  const t = attachThumbar(f.win, d.deps)
  t.setState(PLAYING)
  const [, pause] = f.last()
  f.win.webContents.destroyed = true
  pause.click()
  assert.deepEqual(f.calls.sent, [])
  f.win.destroyed = true
  t.setState(PAUSED)
  assert.equal(f.calls.buttons.length, 1)

  const g = fakeWindow()
  const e = fakeDeps()
  const u = attachThumbar(g.win, e.deps)
  u.setState(PLAYING)
  g.emit('show')
  u.dispose()
  assert.equal(e.timers[0].cleared, true)
  u.setState(PAUSED)
  e.elapse()
  g.emitContents('did-navigate')
  g.last()[1].click()
  assert.equal(g.calls.buttons.length, 1)
  assert.deepEqual(g.calls.sent, [])
})

// ---------------------------------------------------------------------------
// The taskbar's colours.
// ---------------------------------------------------------------------------

test("the taskbar's colours from reg.exe: light only on Windows' own 1", () => {
  const out = (value) =>
    `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\r\n    SystemUsesLightTheme    REG_DWORD    ${value}\r\n\r\n`
  assert.equal(parseTaskbarTheme(out('0x1')), 'light')
  assert.equal(parseTaskbarTheme(out('0x0')), 'dark')
  for (const nothing of ['', null, undefined, 'ERROR: The system was unable to find the specified registry key or value.', '    AppsUseLightTheme    REG_DWORD    0x1']) {
    assert.equal(parseTaskbarTheme(nothing), 'dark', String(nothing))
  }
  assert.deepEqual([...TASKBAR_THEME_QUERY], ['query', PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'])
  assert.equal(PERSONALIZE_KEY, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize')
})

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('watchTaskbar: read at once and on each theme change; a change redraws; a failure is dark; elsewhere nothing', async () => {
  const asked = []
  let answer = Promise.resolve('    SystemUsesLightTheme    REG_DWORD    0x1')
  let themeListener = null
  let displayListener = null
  let changed = 0
  const w = watchTaskbar({
    platform: 'win32',
    query: (args) => {
      asked.push(args)
      return answer
    },
    onThemeChange: (l) => (themeListener = l),
    onDisplayChange: (l) => (displayListener = l),
    changed: () => changed++,
  })
  assert.equal(w.theme(), 'dark', 'dark until Windows has answered')
  await flush()
  assert.deepEqual(asked, [TASKBAR_THEME_QUERY])
  assert.equal(w.theme(), 'light')
  assert.equal(changed, 1)
  // The same answer again: nothing to redraw.
  themeListener()
  await flush()
  assert.equal(changed, 1)
  // reg.exe failing (or no such value): dark.
  answer = Promise.reject(new Error('exit 1'))
  themeListener()
  await flush()
  assert.equal(w.theme(), 'dark')
  assert.equal(changed, 2)
  // A screen's scale: redraw.
  displayListener()
  assert.equal(changed, 3)

  const elsewhere = watchTaskbar({
    platform: 'darwin',
    query: () => assert.fail('never asked off Windows'),
    onThemeChange: () => assert.fail('never listened off Windows'),
    onDisplayChange: () => assert.fail('never listened off Windows'),
    changed: () => assert.fail('never'),
  })
  assert.equal(elsewhere.theme(), 'dark')
})

test('watchTaskbar: changes while reg.exe is still answering are read once more after it, not at once', async () => {
  const resolvers = []
  let themeListener = null
  const w = watchTaskbar({
    platform: 'win32',
    query: () => new Promise((resolve) => resolvers.push(resolve)),
    onThemeChange: (l) => (themeListener = l),
    onDisplayChange: () => {},
    changed: () => {},
  })
  themeListener()
  themeListener()
  assert.equal(resolvers.length, 1, 'one at a time')
  resolvers[0]('SystemUsesLightTheme REG_DWORD 0x0')
  await flush()
  assert.equal(resolvers.length, 2, 'then once more for the changes meanwhile')
  resolvers[1]('SystemUsesLightTheme REG_DWORD 0x1')
  await flush()
  assert.equal(w.theme(), 'light')
  assert.equal(resolvers.length, 2)
})

// ---------------------------------------------------------------------------
// The preload: window.unrlMedia.
// ---------------------------------------------------------------------------

function loadPreload({ origin = 'https://unreleased.world', platform = 'win32' } = {}) {
  const exposed = {}
  const sent = []
  const rendererListeners = {}
  const electronStub = {
    contextBridge: { exposeInMainWorld: (name, api) => (exposed[name] = api) },
    ipcRenderer: {
      send: (channel, ...args) => sent.push([channel, ...args]),
      invoke: async () => null,
      on: (channel, listener) => (rendererListeners[channel] ||= []).push(listener),
    },
  }
  const body = { tagName: 'BODY', getAttribute: () => null }
  const originalLoad = Module._load
  const realWindow = global.window
  const realDocument = global.document
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')
  const realLog = console.log
  const realError = console.error
  const argv = `--unrl-allowed-origins=${JSON.stringify(['https://unreleased.world'])}`
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronStub
    return originalLoad(request, parent, isMain)
  }
  global.window = { location: { origin }, addEventListener() {} }
  global.document = { body, activeElement: body }
  Object.defineProperty(process, 'platform', { configurable: true, value: platform })
  process.argv.push(argv)
  console.log = () => {}
  try {
    delete require.cache[require.resolve('../dist/preload')]
    require('../dist/preload')
  } finally {
    Module._load = originalLoad
    process.argv.splice(process.argv.indexOf(argv), 1)
    Object.defineProperty(process, 'platform', platformDesc)
    console.log = realLog
  }
  const restore = () => {
    console.error = realError
    if (realWindow === undefined) delete global.window
    else global.window = realWindow
    if (realDocument === undefined) delete global.document
    else global.document = realDocument
  }
  /** main sending on a channel, as webContents.send does. */
  const fromMain = (channel, ...args) => (rendererListeners[channel] || []).forEach((l) => l({}, ...args))
  const mediaSent = () => sent.filter(([channel]) => channel === MEDIA_STATE)
  return { api: exposed.unrlMedia, exposed, sent, mediaSent, fromMain, restore }
}

test('window.unrlMedia exists on Windows only, as setState, onCommand and its version', () => {
  const win = loadPreload({ platform: 'win32' })
  try {
    assert.deepEqual(Object.keys(win.exposed).sort(), ['unrlAuth', 'unrlMedia', 'unrlPresence', 'unrlUpdate', 'unrlWindow'])
    assert.deepEqual(Object.keys(win.api).sort(), ['onCommand', 'setState', 'version'])
    assert.equal(win.api.version, 1)
  } finally {
    win.restore()
  }
  for (const platform of ['darwin', 'linux']) {
    const other = loadPreload({ platform })
    try {
      assert.equal(other.exposed.unrlMedia, undefined, platform)
      assert.deepEqual(Object.keys(other.exposed).sort(), ['unrlAuth', 'unrlPresence', 'unrlUpdate', 'unrlWindow'])
    } finally {
      other.restore()
    }
  }
})

test('setState: main hears three booleans or null, and nothing else the page passes', () => {
  const p = loadPreload({ origin: 'https://www.unreleased.world' })
  try {
    p.api.setState({ playing: true, canPrev: false, canNext: true, url: 'https://evil.example', html: '<img>' })
    p.api.setState(null)
    assert.deepEqual(p.mediaSent(), [
      [MEDIA_STATE, { playing: true, canPrev: false, canNext: true }],
      [MEDIA_STATE, null],
    ])
    for (const bad of [undefined, 'playing', 1, true, [], {}, { playing: true }, { playing: 'yes', canPrev: true, canNext: true }]) p.api.setState(bad)
    assert.equal(p.mediaSent().length, 2, 'nothing that is not a state is sent')
  } finally {
    p.restore()
  }
})

test('onCommand: the page hears only the four words, each listener on its own, until it unsubscribes', () => {
  const p = loadPreload()
  try {
    console.error = () => {}
    const heard = []
    p.api.onCommand(() => {
      throw new Error('a broken listener')
    })
    const off = p.api.onCommand((c) => heard.push(c))
    for (const c of ['previous', 'play', 'pause', 'next']) p.fromMain(MEDIA_COMMAND, c)
    for (const bad of ['stop', 'eval', '', null, 1, { command: 'next' }, ['next']]) p.fromMain(MEDIA_COMMAND, bad)
    assert.deepEqual(heard, ['previous', 'play', 'pause', 'next'])
    off()
    p.fromMain(MEDIA_COMMAND, 'next')
    assert.deepEqual(heard, ['previous', 'play', 'pause', 'next'])
    // Not a function: nothing to subscribe, and an unsubscribe that does nothing.
    assert.equal(typeof p.api.onCommand('not a function'), 'function')
  } finally {
    p.restore()
  }
})

test('another origin: setState sends nothing, onCommand hears nothing', () => {
  const p = loadPreload({ origin: 'https://evil.example' })
  try {
    console.error = () => {}
    const heard = []
    p.api.onCommand((c) => heard.push(c))
    p.api.setState(PLAYING)
    p.fromMain(MEDIA_COMMAND, 'next')
    assert.deepEqual(p.mediaSent(), [])
    assert.deepEqual(heard, [])
  } finally {
    p.restore()
  }
})

// ---------------------------------------------------------------------------
// main: the handler, run against a fake Electron on Windows.
// ---------------------------------------------------------------------------

async function loadMainOnWindows() {
  const f = fakeWindow()
  Object.assign(f.win, {
    setMenuBarVisibility() {},
    loadURL: async () => {},
    isMaximized: () => false,
    isFullScreen: () => false,
    setFullScreen() {},
  })
  Object.assign(f.win.webContents, {
    session: { webRequest: { onHeadersReceived() {} } },
    setUserAgent() {},
    setWindowOpenHandler() {},
    openDevTools() {},
    executeJavaScript: async () => false,
    getURL: () => 'https://unreleased.world/',
  })
  const handlers = {}
  const bitmaps = []
  const image = () => ({ isEmpty: () => true, setTemplateImage() {}, resize: () => ({}) })
  const electronStub = {
    app: {
      on() {},
      quit() {},
      requestSingleInstanceLock: () => true,
      setAsDefaultProtocolClient: () => true,
      whenReady: () => Promise.resolve(),
      isReady: () => true,
      getPath: () => path.join(require('node:os').tmpdir(), 'aura-tests-no-such-folder'),
      getVersion: () => '1.0.17',
      isPackaged: true,
    },
    BrowserWindow: Object.assign(function BrowserWindow() {
      return f.win
    }, { getAllWindows: () => [f.win] }),
    ipcMain: {
      on: (channel, listener) => (handlers[channel] = listener),
      handle: (channel, listener) => (handlers[channel] = listener),
    },
    shell: { openExternal() {} },
    Notification: class {
      show() {}
    },
    nativeTheme: { on() {} },
    screen: { getPrimaryDisplay: () => ({ scaleFactor: 1.5 }), on() {} },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      isDestroyed() {
        return false
      }
      on() {}
    },
    Menu: { buildFromTemplate: (template) => ({ template }) },
    nativeImage: {
      createFromPath: image,
      createEmpty: image,
      createFromBitmap: (buffer, options) => {
        bitmaps.push({ length: buffer.length, ...options })
        return { buffer, options }
      },
    },
    clipboard: { writeText() {} },
  }
  const originalLoad = Module._load
  const realInterval = global.setInterval
  const realConsole = { log: console.log, warn: console.warn, error: console.error }
  const realClientId = process.env.DISCORD_CLIENT_ID
  const realUpdates = process.env.AURA_DISABLE_UPDATES
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronStub
    // No reg.exe here: the taskbar reads as dark, without a process.
    if (request === 'child_process') return { ...require('node:child_process'), execFile: (_file, _args, _options, callback) => callback(new Error('not Windows')) }
    return originalLoad(request, parent, isMain)
  }
  global.setInterval = () => ({ unref() {} })
  console.log = console.warn = console.error = () => {}
  process.env.DISCORD_CLIENT_ID = ''
  process.env.AURA_DISABLE_UPDATES = '1'
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
  try {
    delete require.cache[require.resolve('../dist/main')]
    require('../dist/main')
    await new Promise((resolve) => setImmediate(resolve)) // app.whenReady(): the window, then setupIPC
  } finally {
    Module._load = originalLoad
    global.setInterval = realInterval
    Object.assign(console, realConsole)
    Object.defineProperty(process, 'platform', platformDesc)
    if (realClientId === undefined) delete process.env.DISCORD_CLIENT_ID
    else process.env.DISCORD_CLIENT_ID = realClientId
    if (realUpdates === undefined) delete process.env.AURA_DISABLE_UPDATES
    else process.env.AURA_DISABLE_UPDATES = realUpdates
  }
  return { ...f, handlers, bitmaps }
}

test("main's media:state handler, run: the main window's own top frame on an allowed origin sets the buttons; nothing else does", async () => {
  const m = await loadMainOnWindows()
  const onState = m.handlers[MEDIA_STATE]
  assert.equal(typeof onState, 'function', 'setupIPC registers media:state')
  const ours = { sender: m.win.webContents, senderFrame: { url: 'https://www.unreleased.world/yeat', parent: null } }

  const others = [
    ['another page than the main window', { sender: {}, senderFrame: { url: 'https://unreleased.world/', parent: null } }],
    ['a frame inside the page', { sender: m.win.webContents, senderFrame: { url: 'https://unreleased.world/', parent: { url: 'https://unreleased.world/' } } }],
    ['another origin', { sender: m.win.webContents, senderFrame: { url: 'https://evil.example/', parent: null } }],
    ['a look-alike origin', { sender: m.win.webContents, senderFrame: { url: 'https://unreleased.world.evil.example/', parent: null } }],
    ['not a web page', { sender: m.win.webContents, senderFrame: { url: 'file:///Users/someone/page.html', parent: null } }],
    ['a frame already gone', { sender: m.win.webContents, senderFrame: null }],
  ]
  for (const [name, event] of others) {
    onState(event, PLAYING)
    assert.deepEqual(m.calls.buttons, [], `${name}: ignored`)
  }
  for (const bad of [undefined, 'playing', { playing: true }, { playing: 1, canPrev: true, canNext: true }]) onState(ours, bad)
  assert.deepEqual(m.calls.buttons, [], 'not a state: ignored')

  onState(ours, PLAYING)
  assert.deepEqual(m.shown(), ['Previous', 'Pause', 'Next'])
  // The primary screen at 150%: Windows' 24 px icon, its one bitmap at scale 1 (the one Electron uses).
  assert.deepEqual(m.bitmaps[0], { length: 24 * 24 * 4, width: 24, height: 24, scaleFactor: 1 })
  m.last()[2].click()
  assert.deepEqual(m.calls.sent.filter(([channel]) => channel === MEDIA_COMMAND), [[MEDIA_COMMAND, 'next']])

  // Others cannot take them down either; our page's null does.
  for (const [, event] of others) onState(event, null)
  assert.equal(m.calls.buttons.length, 1)
  onState(ours, null)
  assert.deepEqual(m.shown(), [])
  // A reload takes them down too (did-navigate), once they were back.
  onState(ours, PAUSED)
  m.emitContents('did-navigate')
  assert.deepEqual(m.shown(), [])
})

test('main: the handler guards like the others, the buttons are wired in a try, and go with the window', () => {
  const main = code('app/main.ts')
  const guard = main.slice(main.indexOf('const isMediaCaller'), main.indexOf('ipcMain.on(MEDIA_STATE'))
  assert.match(guard, /event\.sender === mainWindow\.webContents/)
  assert.match(guard, /event\.senderFrame\.parent === null/)
  assert.match(guard, /isOriginAllowed\(event\.senderFrame\?\.url, ALLOWED_ORIGINS\)/)
  const handler = main.slice(main.indexOf('ipcMain.on(MEDIA_STATE'), main.indexOf("ipcMain.handle('presence:ping'"))
  assert.match(handler, /if \(!isMediaCaller\(event\)\) return/)
  assert.match(handler, /parseMediaState\(value\)/)
  assert.match(handler, /if \(state === undefined\) return/)

  const create = main.slice(main.indexOf('function createWindow'), main.indexOf('function setupIPC'))
  assert.match(create, /try \{\s*thumbar = attachThumbar\(mainWindow, \{/)
  assert.match(create, /nativeImage\.createFromBitmap\(pixels, \{ width: size, height: size, scaleFactor: 1 \}\)/)
  assert.match(create, /scaleFactor: \(\) => screen\.getPrimaryDisplay\(\)\.scaleFactor/)
  assert.match(create, /mainWindow\.on\('closed', \(\) => \{[^}]*thumbar\?\.dispose\(\)\s*thumbar = null/)

  // reg.exe by its full path, hidden; started once the app is ready.
  const watch = main.slice(main.indexOf('function watchTaskbarForThumbar'), main.indexOf("app.on('open-url'"))
  assert.match(watch, /path\.join\(process\.env\.SystemRoot \|\| 'C:\\\\Windows', 'System32', 'reg\.exe'\)/)
  assert.match(watch, /windowsHide: true/)
  assert.match(main.slice(main.indexOf('app.whenReady()')), /startUpdater\(\)\s*watchTaskbarForThumbar\(\)/)

  // The preload names the same channels.
  const preload = code('app/preload.ts')
  assert.ok(preload.includes(`ipcRenderer.send('${MEDIA_STATE}', read)`))
  assert.ok(preload.includes(`ipcRenderer.on('${MEDIA_COMMAND}'`))
  assert.match(preload, /if \(PLATFORM === 'win32'\) contextBridge\.exposeInMainWorld\('unrlMedia', unrlMediaAPI\)/)
})
