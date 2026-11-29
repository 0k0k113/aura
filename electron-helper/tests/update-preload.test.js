// tests/update-preload.test.js
//
// What the page can do about updates (app/preload.ts unrlUpdate, main.ts
// 'update:*'): read the state, ask for a check, ask for the restart. It hands
// nothing in (no URL, version or file reaches main, whatever it passes), it
// gets back only status / current / version, and only the main window's own
// page on an allowed origin is answered.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const ROOT = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

function loadPreload(origin, answers = {}) {
  const exposed = {}
  const invoked = []
  const electronStub = {
    contextBridge: { exposeInMainWorld: (name, api) => (exposed[name] = api) },
    ipcRenderer: {
      send() {},
      invoke: async (channel, ...args) => {
        invoked.push([channel, ...args])
        return answers[channel] ?? null
      },
      on() {},
    },
  }
  const body = { tagName: 'BODY', getAttribute: () => null }
  const originalLoad = Module._load
  const realWindow = global.window
  const realDocument = global.document
  const realLog = console.log
  const realError = console.error
  const argv = `--unrl-allowed-origins=${JSON.stringify(['https://unreleased.world'])}`
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronStub
    return originalLoad(request, parent, isMain)
  }
  global.window = { location: { origin }, addEventListener() {} }
  global.document = { body, activeElement: body }
  process.argv.push(argv)
  console.log = () => {}
  try {
    delete require.cache[require.resolve('../dist/preload')]
    require('../dist/preload')
  } finally {
    Module._load = originalLoad
    process.argv.splice(process.argv.indexOf(argv), 1)
    console.log = realLog
  }
  const restore = () => {
    console.error = realError
    if (realWindow === undefined) delete global.window
    else global.window = realWindow
    if (realDocument === undefined) delete global.document
    else global.document = realDocument
  }
  return { api: exposed.unrlUpdate, invoked, restore }
}

test('unrlUpdate is three questions and a version, nothing else', () => {
  const p = loadPreload('https://unreleased.world')
  try {
    assert.deepEqual(Object.keys(p.api).sort(), ['check', 'getState', 'restart', 'version'])
    assert.equal(p.api.version, 1)
  } finally {
    p.restore()
  }
})

test('whatever the page passes, main hears only the channel', async () => {
  const p = loadPreload('https://unreleased.world', {
    'update:get-state': { status: 'ready', current: '1.0.16', version: '1.0.17' },
    'update:check': { status: 'idle', current: '1.0.16', version: null },
    'update:restart': true,
  })
  try {
    await p.api.getState('https://evil.example/aura.zip')
    await p.api.check({ url: 'https://evil.example', version: '9.9.9' })
    await p.api.restart('/tmp/evil.app')
    assert.deepEqual(p.invoked, [['update:get-state'], ['update:check'], ['update:restart']])
  } finally {
    p.restore()
  }
})

test('the page gets status, current and version back, and nothing it should not', async () => {
  const p = loadPreload('https://www.unreleased.world', {
    'update:get-state': { status: 'ready', current: '1.0.16', version: '1.0.17', path: '/Users/me/secret', error: 'x' },
    'update:restart': 'yes',
  })
  try {
    assert.deepEqual(await p.api.getState(), { status: 'ready', current: '1.0.16', version: '1.0.17' })
    assert.equal(await p.api.restart(), false, 'only a true is true')
  } finally {
    p.restore()
  }
  const odd = loadPreload('https://unreleased.world', { 'update:get-state': { status: 'pwned', current: '1.0.16' } })
  try {
    assert.equal(await odd.api.getState(), null)
  } finally {
    odd.restore()
  }
})

test('another origin is never answered, and main is never asked', async () => {
  const p = loadPreload('https://evil.example', { 'update:restart': true })
  try {
    console.error = () => {}
    assert.equal(await p.api.getState(), null)
    assert.equal(await p.api.check(), null)
    assert.equal(await p.api.restart(), false)
    assert.deepEqual(p.invoked, [])
  } finally {
    p.restore()
  }
})

test("main answers 'update:*' only for the main window's own page on an allowed origin", () => {
  const main = read('app/main.ts')
  const guard = main.slice(main.indexOf('const isUpdateCaller'), main.indexOf("ipcMain.handle('update:get-state'"))
  assert.match(guard, /event\.sender === mainWindow\.webContents/)
  assert.match(guard, /isOriginAllowed\(event\.senderFrame\?\.url, ALLOWED_ORIGINS\)/)
  for (const channel of ['update:get-state', 'update:check', 'update:restart']) {
    const start = main.indexOf(`ipcMain.handle('${channel}'`)
    assert.ok(start > -1, `no ${channel} handler`)
    const line = main.slice(start, main.indexOf('\n', start))
    assert.match(line, /\(event\) => /, `${channel} takes no arguments from the page`)
    assert.match(line, /isUpdateCaller\(event\) && updater \?/, `${channel} is not guarded`)
  }
})
