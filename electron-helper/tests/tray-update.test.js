// tests/tray-update.test.js
//
// The updater's line in the tray (app/tray.ts TrayUpdates): "Restart to update
// to vX" appears as soon as an update is ready, stays, and clicking it asks
// the updater to restart; the menu is redrawn only when that line changes, so
// the no-rebuild-while-idle rule (tests/tray.test.js) still holds.

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')

function loadTray(updates) {
  const menus = []
  let intervalFn = null
  const electronStub = {
    app: { getVersion: () => '1.0.16' },
    Tray: class {
      setToolTip() {}
      setContextMenu() {}
      isDestroyed() {
        return false
      }
      on() {}
    },
    Menu: {
      buildFromTemplate: (template) => {
        menus.push(template)
        return { template }
      },
    },
    BrowserWindow: class {},
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true, setTemplateImage() {}, resize: () => ({}) }),
      createEmpty: () => ({ isEmpty: () => true, setTemplateImage() {}, resize: () => ({}) }),
    },
    Notification: class {
      show() {}
    },
    clipboard: { writeText() {} },
  }
  const realSetInterval = global.setInterval
  global.setInterval = (fn) => {
    intervalFn = fn
    return { unref() {} }
  }
  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronStub
    return originalLoad(request, parent, isMain)
  }
  try {
    delete require.cache[require.resolve('../dist/tray')]
    delete require.cache[require.resolve('../dist/metrics')]
    const { createTray } = require('../dist/tray')
    const status = { connected: true, hasUser: true, activitiesSent: 1, activitiesDropped: 0, lastActivityAt: 1, lastError: null, clientIdPresent: true, pendingRequests: 0 }
    createTray(() => null, { getStatus: () => status, clearActivity() {} }, () => {}, updates)
  } finally {
    Module._load = originalLoad
    global.setInterval = realSetInterval
  }
  return { menus, tick: () => intervalFn && intervalFn() }
}

function fakeUpdates() {
  let item = null
  const listeners = new Set()
  const acted = []
  return {
    acted,
    set(next) {
      item = next
      for (const listener of listeners) listener()
    },
    updates: {
      item: () => item,
      act: (action) => acted.push(action),
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      diagnostics: () => ({ status: 'idle' }),
    },
  }
}

const labels = (template) => template.map((entry) => entry.label).filter(Boolean)

test('no update, no line; a ready update shows at once and stays', () => {
  const fake = fakeUpdates()
  const { menus, tick } = loadTray(fake.updates)
  assert.equal(menus.length, 1)
  assert.ok(!labels(menus[0]).some((l) => /update/i.test(l)))

  fake.set({ label: 'Restart to update to v1.0.17', action: 'restart' })
  assert.equal(menus.length, 2, 'redrawn as soon as the update is ready')
  assert.ok(labels(menus[1]).includes('Restart to update to v1.0.17'))

  for (let i = 0; i < 100; i++) tick()
  fake.set({ label: 'Restart to update to v1.0.17', action: 'restart' })
  assert.equal(menus.length, 2, 'never redrawn while nothing changes')

  const entry = menus[1].find((e) => e.label === 'Restart to update to v1.0.17')
  assert.notEqual(entry.enabled, false)
  entry.click()
  assert.deepEqual(fake.acted, ['restart'])
})

test('a line with nothing to do is greyed out', () => {
  const fake = fakeUpdates()
  const { menus } = loadTray(fake.updates)
  fake.set({ label: 'Downloading update v1.0.17…', action: null })
  const entry = menus.at(-1).find((e) => e.label === 'Downloading update v1.0.17…')
  assert.equal(entry.enabled, false)
  entry.click()
  assert.deepEqual(fake.acted, [])
})

test('a tray without an updater is the tray it always was', () => {
  const { menus } = loadTray(undefined)
  assert.equal(menus.length, 1)
  assert.deepEqual(labels(menus[0]).slice(0, 3), ['aura', 'Discord: active', 'Copy diagnostics'])
})
