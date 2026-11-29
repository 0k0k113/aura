// tests/updater.test.js
//
// The updater end to end (app/updater.ts) against a fake GitHub: a newer
// release is found, its signed manifest verified, the file downloaded and
// checked, and the person asked once; "Restart to update" runs the installer
// (or the macOS helper, or replaces the AppImage) and quits; quitting applies
// it without reopening. The same version, an older one, a manifest signed by
// someone else and a tampered file all end in no update with nothing left
// behind. The ETag is sent and a 304 reuses the last answer; a rate limit
// waits; the page's "check now" is throttled.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { Updater, MANUAL_CHECK_GAP_MS } = require('../dist/updater')
const { RELEASES_PAGE } = require('../dist/updateCore')

const API = 'https://api.github.com/repos/0k0k113/aura/releases/latest'
const ETAG = 'W/"abc123"'

function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  return { publicPem: publicKey.export({ type: 'spki', format: 'pem' }), privateKey }
}

function answer(status, headers = {}, body = null) {
  return {
    statusCode: status,
    headers,
    resume() {},
    destroy() {},
    async *[Symbol.asyncIterator]() {
      if (body) yield Buffer.from(body)
    },
  }
}

/**
 * A fake GitHub serving release `tag` with these files, a manifest of them
 * signed by `signer`, and `served` overriding what a download actually returns.
 */
function fakeGitHub({ tag = 'v1.0.16', files, signer, served = {}, apiStatus = 200, apiHeaders = {}, omitManifest = false }) {
  const version = tag.slice(1)
  const manifest = {
    schema: 1,
    product: 'aura',
    version,
    tag,
    date: '2026-11-29T01:00:00.000Z',
    assets: Object.entries(files).map(([name, content]) => ({
      name,
      size: content.length,
      sha512: crypto.createHash('sha512').update(content).digest('hex'),
    })),
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
  const all = {
    ...files,
    ...(omitManifest ? {} : { 'aura-update.json': manifestBytes, 'aura-update.json.sig': crypto.sign(null, manifestBytes, signer).toString('base64') + '\n' }),
    ...served,
  }
  const asked = []
  const transport = async (url, headers) => {
    asked.push({ url: url.href, headers })
    if (url.href === API) {
      if (apiStatus !== 200) return answer(apiStatus, apiHeaders)
      if (headers['If-None-Match'] === ETAG) return answer(304, { etag: ETAG })
      const body = JSON.stringify({ tag_name: tag, draft: false, prerelease: false, assets: Object.keys(all).map((name) => ({ name })) })
      return answer(200, { etag: ETAG, 'content-length': String(Buffer.byteLength(body)) }, body)
    }
    const download = /^https:\/\/github\.com\/0k0k113\/aura\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url.href)
    if (download) return answer(302, { location: `https://release-assets.githubusercontent.com/assets/${download[2]}?sig=x` })
    const storage = /^https:\/\/release-assets\.githubusercontent\.com\/assets\/([^?]+)\?sig=x$/.exec(url.href)
    if (storage && all[decodeURIComponent(storage[1])] !== undefined) {
      const body = all[decodeURIComponent(storage[1])]
      return answer(200, { 'content-length': String(Buffer.byteLength(body)) }, body)
    }
    return answer(404)
  }
  const requestsFor = (name) => asked.filter((a) => a.url.endsWith(`/${name}`) || a.url.includes(`/assets/${name}?`))
  return { transport, asked, requestsFor }
}

/** Everything the updater touches, recorded. */
function harness({ platform = 'win32', arch = 'x64', current = '1.0.15', env = {}, exePath, keys = keyPair(), github, askToRestart = false, askToDownload = false, isPackaged = true, publicKeyPem, userData, run } = {}) {
  userData = userData || fs.mkdtempSync(path.join(os.tmpdir(), 'aura-updater-'))
  const calls = { spawn: [], quit: 0, relaunch: [], openExternal: [], askToRestart: [], askToDownload: [], logs: [] }
  const timers = []
  let clock = Date.parse('2026-11-29T02:00:00Z')
  const updater = new Updater({
    currentVersion: current,
    platform,
    arch,
    env,
    isPackaged,
    pid: 4242,
    exePath: exePath || 'C:\\Users\\me\\AppData\\Local\\Programs\\aura\\aura.exe',
    userDataDir: userData,
    publicKeyPem: publicKeyPem ?? keys.publicPem,
    transport: github.transport,
    log: (line) => calls.logs.push(line),
    now: () => clock,
    random: () => 0.5,
    timers: { set: (fn, ms) => (timers.push({ fn, ms }), timers.length), clear() {} },
    system: {
      spawn: (file, args, options) => {
        calls.spawn.push({ file, args, options })
        return { unref() {} }
      },
      quit: () => calls.quit++,
      relaunch: (options) => calls.relaunch.push(options),
      openExternal: (url) => calls.openExternal.push(url),
      run: run || (async () => ({ code: 0, stdout: '', stderr: '' })),
    },
    ui: {
      askToRestart: async (version) => (calls.askToRestart.push(version), askToRestart),
      askToDownload: async (version, reason) => (calls.askToDownload.push([version, reason]), askToDownload),
    },
  })
  return {
    updater,
    calls,
    timers,
    userData,
    advance: (ms) => (clock += ms),
    cleanup: () => fs.rmSync(userData, { recursive: true, force: true }),
    updateFiles: () => {
      const dir = path.join(userData, 'aura-updates')
      if (!fs.existsSync(dir)) return []
      return fs.readdirSync(dir, { recursive: true }).filter((p) => fs.statSync(path.join(dir, p)).isFile())
    },
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

const INSTALLER = crypto.randomBytes(20_000)

test('finds a newer version, verifies it, and asks once: Windows', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER, 'Aura-mac-arm64.zip': Buffer.from('zip') }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    const state = await h.updater.checkNow()
    assert.deepEqual(state, { status: 'ready', current: '1.0.15', version: '1.0.16' })
    assert.deepEqual(Object.keys(state).sort(), ['current', 'status', 'version'], 'the page learns no paths or URLs')
    await tick()
    assert.deepEqual(h.calls.askToRestart, ['1.0.16'])
    assert.deepEqual(h.updater.trayItem(), { label: 'Restart to update to v1.0.16', action: 'restart' })
    assert.deepEqual(h.updateFiles().map((p) => path.basename(p)), ['Aura-win-x64.exe'])
    assert.equal(github.requestsFor('Aura-mac-arm64.zip').length, 0, 'only this platform’s file is fetched')
    assert.equal(h.calls.spawn.length, 0, 'nothing runs before the person says so')

    // Later checks while it waits ask nobody anything, and never ask again.
    h.advance(MANUAL_CHECK_GAP_MS + 1)
    await h.updater.checkNow()
    await tick()
    assert.deepEqual(h.calls.askToRestart, ['1.0.16'])
  } finally {
    h.cleanup()
  }
})

test('"Restart to update" runs the installer silently and quits; it happens once', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    await h.updater.checkNow()
    assert.equal(h.updater.restartToUpdate(), true)
    assert.equal(h.calls.spawn.length, 1)
    const run = h.calls.spawn[0]
    assert.equal(path.basename(run.file), 'Aura-win-x64.exe')
    assert.ok(run.file.startsWith(path.join(h.userData, 'aura-updates') + path.sep))
    assert.deepEqual(run.args, ['--updated', '/S', '--force-run'])
    assert.equal(run.options.detached, true)
    assert.equal(h.calls.quit, 1)
    assert.equal(h.updater.getState().status, 'applying')
    assert.equal(h.updater.restartToUpdate(), false)
    h.updater.applyOnQuit()
    assert.equal(h.calls.spawn.length, 1, 'quitting does not run it a second time')
  } finally {
    h.cleanup()
  }
})

test('saying yes in the prompt restarts into it', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github, askToRestart: true })
  try {
    await h.updater.checkNow()
    await tick()
    assert.equal(h.calls.spawn.length, 1)
    assert.equal(h.calls.quit, 1)
  } finally {
    h.cleanup()
  }
})

test('quitting instead applies it without reopening aura', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    await h.updater.checkNow()
    h.updater.applyOnQuit()
    assert.equal(h.calls.spawn.length, 1)
    assert.deepEqual(h.calls.spawn[0].args, ['--updated', '/S'])
    assert.equal(h.calls.quit, 0)
  } finally {
    h.cleanup()
  }
})

test('the installer is checked again right before it runs', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    await h.updater.checkNow()
    const file = path.join(h.userData, 'aura-updates', h.updateFiles()[0])
    fs.writeFileSync(file, crypto.randomBytes(INSTALLER.length))
    assert.equal(h.updater.restartToUpdate(), false)
    assert.equal(h.calls.spawn.length, 0)
    assert.equal(h.calls.quit, 0)
    assert.equal(h.updater.getState().status, 'error')
  } finally {
    h.cleanup()
  }
})

test('the same version, or an older one, is never installed', async () => {
  for (const [current, tag] of [['1.0.16', 'v1.0.16'], ['1.0.16', 'v1.0.15'], ['1.0.16', 'v1.0.9']]) {
    const keys = keyPair()
    const github = fakeGitHub({ tag, files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
    const h = harness({ keys, github, current })
    try {
      const state = await h.updater.checkNow()
      assert.deepEqual(state, { status: 'idle', current, version: null }, `${current} vs ${tag}`)
      assert.equal(github.requestsFor('aura-update.json').length, 0, 'it did not even read the manifest')
      assert.equal(github.requestsFor('Aura-win-x64.exe').length, 0)
      assert.equal(h.calls.askToRestart.length, 0)
    } finally {
      h.cleanup()
    }
  }
})

test('a manifest signed by anyone else means no update, and nothing downloaded', async () => {
  const ours = keyPair()
  const theirs = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: theirs.privateKey })
  const h = harness({ keys: ours, github })
  try {
    const state = await h.updater.checkNow()
    assert.equal(state.status, 'error')
    assert.equal(github.requestsFor('Aura-win-x64.exe').length, 0)
    assert.deepEqual(h.updateFiles(), [])
    assert.ok(h.calls.logs.some((l) => /signature: does not match/.test(l)))
    assert.equal(h.updater.restartToUpdate(), false)
  } finally {
    h.cleanup()
  }
})

test('a release without a signed manifest is skipped until it has one', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey, omitManifest: true })
  const h = harness({ keys, github })
  try {
    const state = await h.updater.checkNow()
    assert.equal(state.status, 'error')
    assert.ok(h.calls.logs.some((l) => /no signed manifest/.test(l)))
    assert.equal(github.requestsFor('Aura-win-x64.exe').length, 0)
  } finally {
    h.cleanup()
  }
})

test('a download that is not the signed file is thrown away', async () => {
  const keys = keyPair()
  const github = fakeGitHub({
    files: { 'Aura-win-x64.exe': INSTALLER },
    signer: keys.privateKey,
    served: { 'Aura-win-x64.exe': crypto.randomBytes(INSTALLER.length) },
  })
  const h = harness({ keys, github })
  try {
    const state = await h.updater.checkNow()
    assert.equal(state.status, 'error')
    assert.deepEqual(h.updateFiles(), [])
    assert.equal(h.calls.askToRestart.length, 0)
  } finally {
    h.cleanup()
  }
})

test('the ETag goes with every check, and a 304 reuses the saved answer (also after a restart)', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ tag: 'v1.0.15', files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const first = harness({ keys, github })
  try {
    await first.updater.checkNow()
    assert.equal(github.asked[0].headers['If-None-Match'], undefined)
    assert.equal(github.asked[0].headers['User-Agent'], 'aura-updater/1.0.15')

    // The next launch, same userData: it starts from the saved ETag.
    const second = harness({ keys, github, userData: first.userData })
    second.updater.start()
    await second.updater.checkNow()
    const apiCalls = github.asked.filter((a) => a.url === API)
    assert.equal(apiCalls.length, 2)
    assert.equal(apiCalls[1].headers['If-None-Match'], ETAG)
    assert.equal(second.updater.getState().status, 'idle')
    second.updater.stop()
  } finally {
    first.cleanup()
  }
})

test('a rate limit waits for the time GitHub names', async () => {
  const keys = keyPair()
  const reset = Math.floor(Date.parse('2026-11-29T02:40:00Z') / 1000)
  const github = fakeGitHub({
    files: { 'Aura-win-x64.exe': INSTALLER },
    signer: keys.privateKey,
    apiStatus: 403,
    apiHeaders: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
  })
  const h = harness({ keys, github })
  try {
    const state = await h.updater.checkNow()
    assert.equal(state.status, 'idle')
    const next = h.timers.at(-1)
    assert.equal(next.ms, 40 * 60_000)
    // The page asking again meanwhile does not reach GitHub.
    h.advance(MANUAL_CHECK_GAP_MS + 1)
    await h.updater.checkNow()
    assert.equal(github.asked.length, 1)
  } finally {
    h.cleanup()
  }
})

test("the page's check now is throttled to one every ten minutes", async () => {
  const keys = keyPair()
  const github = fakeGitHub({ tag: 'v1.0.15', files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    await Promise.all([h.updater.checkNow(), h.updater.checkNow()])
    await h.updater.checkNow()
    h.advance(MANUAL_CHECK_GAP_MS - 1000)
    await h.updater.checkNow()
    assert.equal(github.asked.length, 1)
    h.advance(2000)
    await h.updater.checkNow()
    assert.equal(github.asked.length, 2)
  } finally {
    h.cleanup()
  }
})

test('a copy that cannot replace itself is told once per version, with the release page', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-linux-amd64.deb': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github, platform: 'linux', arch: 'x64', env: {}, askToDownload: true })
  try {
    const state = await h.updater.checkNow()
    assert.deepEqual(state, { status: 'available', current: '1.0.15', version: '1.0.16' })
    await tick()
    assert.equal(h.calls.askToDownload.length, 1)
    assert.match(h.calls.askToDownload[0][1], /\.deb or the \.zip/)
    assert.deepEqual(h.calls.openExternal, [RELEASES_PAGE])
    assert.deepEqual(h.updater.trayItem(), { label: 'Download aura v1.0.16', action: 'download' })
    assert.equal(github.requestsFor('Aura-linux-amd64.deb').length, 0, 'nothing is downloaded')

    h.advance(MANUAL_CHECK_GAP_MS + 1)
    await h.updater.checkNow()
    await tick()
    assert.equal(h.calls.askToDownload.length, 1, 'asked once per version per launch')
  } finally {
    h.cleanup()
  }
})

test('off with the placeholder key, in a development build, or by AURA_DISABLE_UPDATES', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  for (const options of [
    { publicKeyPem: require('../dist/updateCore').AURA_UPDATE_PUBLIC_KEY_PEM.replace(/^(?!-).*$/m, 'PLACEHOLDER') },
    { isPackaged: false },
    { env: { AURA_DISABLE_UPDATES: '1' } },
    { current: 'dev' },
  ]) {
    const h = harness({ keys, github, ...options })
    try {
      h.updater.start()
      const state = await h.updater.checkNow()
      assert.equal(state.status, 'disabled', JSON.stringify(options).slice(0, 60))
      assert.equal(h.timers.length, 0, 'no check is ever scheduled')
    } finally {
      h.cleanup()
    }
  }
  assert.equal(github.asked.length, 0)
})

test('the first check comes 45 s to 3 min after launch, then about every four hours', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ tag: 'v1.0.15', files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    h.updater.start()
    const first = h.timers.find((t) => t.ms !== 30_000)
    assert.ok(first.ms >= 45_000 && first.ms <= 180_000, `first check after ${first.ms} ms`)
    first.fn()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const next = h.timers.at(-1)
    assert.ok(next.ms >= 3.5 * 3600_000 && next.ms <= 4.5 * 3600_000, `next check after ${next.ms} ms`)
  } finally {
    h.cleanup()
  }
})

test('macOS: the verified bundle is swapped in by the helper, with exact arguments', async () => {
  const keys = keyPair()
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aura-mac-')))
  const appPath = path.join(root, 'Applications', 'aura.app')
  fs.mkdirSync(path.join(appPath, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(path.join(appPath, 'Contents', 'MacOS', 'aura'), '')
  const zip = crypto.randomBytes(30_000)
  const github = fakeGitHub({ files: { 'Aura-mac-arm64.zip': zip, 'Aura-mac-x64.zip': Buffer.from('intel') }, signer: keys.privateKey })
  const ran = []
  const run = async (file, args) => {
    ran.push([file, ...args])
    if (file === '/usr/bin/ditto') {
      const app = path.join(args[3], 'aura.app')
      fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true })
      fs.writeFileSync(
        path.join(app, 'Contents', 'Info.plist'),
        '<plist><dict><key>CFBundleIdentifier</key><string>world.unreleased.presence</string><key>CFBundleShortVersionString</key><string>1.0.16</string><key>CFBundleExecutable</key><string>aura</string></dict></plist>',
      )
      fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'aura'), '', { mode: 0o755 })
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const h = harness({ keys, github, platform: 'darwin', arch: 'arm64', exePath: path.join(appPath, 'Contents', 'MacOS', 'aura'), run })
  try {
    const state = await h.updater.checkNow()
    assert.equal(state.status, 'ready', h.calls.logs.join('\n'))
    assert.deepEqual(ran.map((r) => r[0]), ['/usr/bin/ditto', '/usr/bin/codesign'])
    assert.equal(github.requestsFor('Aura-mac-x64.zip').length, 0)

    assert.equal(h.updater.restartToUpdate(), true)
    const { file, args, options } = h.calls.spawn[0]
    const updates = path.join(h.userData, 'aura-updates')
    assert.equal(file, '/bin/sh')
    assert.equal(args.length, 6)
    assert.ok(args[0].startsWith(updates + path.sep) && args[0].endsWith('.sh'))
    assert.equal(fs.statSync(args[0]).mode & 0o777, 0o700)
    assert.deepEqual(args.slice(1, 3), ['4242', appPath])
    assert.ok(args[3].startsWith(updates + path.sep) && args[3].endsWith('aura.app'))
    assert.deepEqual(args.slice(4), [updates, '1'])
    assert.equal(options.detached, true)
    assert.deepEqual(options.env, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' })
    assert.equal(h.calls.quit, 1)
  } finally {
    h.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('macOS: an app it cannot write to is told, not updated', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-mac-arm64.zip': Buffer.from('zip') }, signer: keys.privateKey })
  const h = harness({ keys, github, platform: 'darwin', arch: 'arm64', exePath: '/Volumes/aura/aura.app/Contents/MacOS/aura' })
  try {
    const state = await h.updater.checkNow()
    assert.equal(state.status, 'available')
    assert.equal(github.requestsFor('Aura-mac-arm64.zip').length, 0)
  } finally {
    h.cleanup()
  }
})

test('Linux AppImage: the file is replaced and aura reopens from it', async () => {
  const keys = keyPair()
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aura-appimage-')))
  const target = path.join(root, 'Aura-linux-x86_64.AppImage')
  fs.writeFileSync(target, 'old', { mode: 0o755 })
  const image = crypto.randomBytes(25_000)
  const github = fakeGitHub({ files: { 'Aura-linux-x86_64.AppImage': image }, signer: keys.privateKey })
  const h = harness({ keys, github, platform: 'linux', arch: 'x64', env: { APPIMAGE: target } })
  try {
    assert.equal((await h.updater.checkNow()).status, 'ready')
    assert.equal(fs.readFileSync(target, 'utf8'), 'old', 'nothing replaced before the restart')
    assert.equal(h.updater.restartToUpdate(), true)
    assert.deepEqual(fs.readFileSync(target), image)
    assert.deepEqual(h.calls.relaunch, [{ execPath: target, args: [] }])
    assert.equal(h.calls.quit, 1)
  } finally {
    h.cleanup()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('an update that did not go in is offered as a download next launch, not retried', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const first = harness({ keys, github })
  try {
    await first.updater.checkNow()
    assert.equal(first.updater.restartToUpdate(), true)
    const saved = JSON.parse(fs.readFileSync(path.join(first.userData, 'aura-update-state.json'), 'utf8'))
    assert.equal(saved.attempted, '1.0.16')

    // Next launch, still 1.0.15: the installer did not do its job.
    const downloadsBefore = github.requestsFor('Aura-win-x64.exe').length
    const second = harness({ keys, github, userData: first.userData })
    second.updater.start()
    const state = await second.updater.checkNow()
    assert.equal(state.status, 'available')
    assert.equal(second.calls.askToDownload.length, 1)
    assert.match(second.calls.askToDownload[0][1], /did not install itself/)
    assert.equal(github.requestsFor('Aura-win-x64.exe').length, downloadsBefore, 'not downloaded again')
    second.updater.stop()

    // And the launch after that still only offers it (no failing restart every other launch).
    const again = harness({ keys, github, userData: first.userData })
    again.updater.start()
    assert.equal((await again.updater.checkNow()).status, 'available')
    assert.equal(github.requestsFor('Aura-win-x64.exe').length, downloadsBefore)
    again.updater.stop()

    // A launch on the new version: it went in, nothing to say.
    fs.writeFileSync(path.join(first.userData, 'aura-update-state.json'), JSON.stringify({ etag: null, release: null, attempted: '1.0.16' }))
    const third = harness({ keys, github, userData: first.userData, current: '1.0.16' })
    third.updater.start()
    assert.equal((await third.updater.checkNow()).status, 'idle')
    const after = JSON.parse(fs.readFileSync(path.join(first.userData, 'aura-update-state.json'), 'utf8'))
    assert.equal(after.attempted, null)
    assert.equal(after.failed, null, 'on the version it failed for, nothing is left to remember')
    third.updater.stop()
  } finally {
    first.cleanup()
  }
})

test('an apply that cannot even start leaves no attempt behind', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    await h.updater.checkNow()
    fs.writeFileSync(path.join(h.userData, 'aura-updates', h.updateFiles()[0]), 'tampered')
    assert.equal(h.updater.restartToUpdate(), false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.userData, 'aura-update-state.json'), 'utf8')).attempted, null)
  } finally {
    h.cleanup()
  }
})

test('a version that did not go in is not tried again, but a newer one is', async () => {
  const keys = keyPair()
  const github = fakeGitHub({ tag: 'v1.0.17', files: { 'Aura-win-x64.exe': INSTALLER }, signer: keys.privateKey })
  const h = harness({ keys, github })
  try {
    fs.writeFileSync(path.join(h.userData, 'aura-update-state.json'), JSON.stringify({ etag: null, release: null, attempted: null, failed: '1.0.16' }))
    h.updater.start()
    assert.equal((await h.updater.checkNow()).status, 'ready')
    h.updater.stop()
  } finally {
    h.cleanup()
  }
})
