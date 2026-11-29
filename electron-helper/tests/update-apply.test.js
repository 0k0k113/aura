// tests/update-apply.test.js
//
// Putting an update in place (app/updateApply.ts). The macOS swap script runs
// for real here, under /bin/sh with the PATH aura gives it, against dummy
// bundles in a temp folder: it swaps, it rolls back when the last step fails,
// and it refuses anything that is not the running .app and a verified .app
// inside aura's own update folder. Nothing here launches anything.

const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync, spawn } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const apply = require('../dist/updateApply')

const noShell = process.platform === 'win32'

/** A dummy bundle whose Info.plist says which one it is. */
function makeBundle(appPath, label, { version = '1.0.16', id = apply.MAC_BUNDLE_ID, executable = 'aura' } = {}) {
  fs.mkdirSync(path.join(appPath, 'Contents', 'MacOS'), { recursive: true })
  fs.writeFileSync(
    path.join(appPath, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key>
  <string>${id}</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleExecutable</key>
  <string>${executable}</string>
  <key>Label</key><string>${label}</string>
</dict></plist>
`,
  )
  fs.writeFileSync(path.join(appPath, 'Contents', 'MacOS', 'aura'), `#!/bin/sh\n# ${label}\n`, { mode: 0o755 })
  return appPath
}

const labelOf = (appPath) => /<key>Label<\/key><string>([^<]*)</.exec(fs.readFileSync(path.join(appPath, 'Contents', 'Info.plist'), 'utf8'))?.[1]

/** /Applications-like folder with the old app, and aura's update folder with the new one. */
function world() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aura-swap-')))
  const applications = path.join(root, 'Applications With Spaces')
  const updates = path.join(root, 'userData', 'aura-updates')
  const staged = path.join(updates, '1.0.16-abc', 'app')
  fs.mkdirSync(applications, { recursive: true })
  fs.mkdirSync(staged, { recursive: true, mode: 0o700 })
  const app = makeBundle(path.join(applications, 'aura.app'), 'old', { version: '1.0.15' })
  const newApp = makeBundle(path.join(staged, 'aura.app'), 'new')
  const script = apply.writeMacSwapScript(path.join(updates, '1.0.16-abc'))
  return { root, applications, updates, app, newApp, script }
}

/** A pid that has already exited. */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'])
  return Number(child.stdout.toString())
}

function runSwap(w, args, env = {}) {
  return spawnSync('/bin/sh', [w.script, ...args], { env: { PATH: apply.HELPER_PATH, ...env }, encoding: 'utf8' })
}

const leftovers = (w) => fs.readdirSync(w.applications).filter((n) => n !== 'aura.app')

test('the swap puts the new bundle where the old one was, and removes the old one', { skip: noShell }, () => {
  const w = world()
  try {
    const result = runSwap(w, [String(deadPid()), w.app, w.newApp, w.updates, '0'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(labelOf(w.app), 'new')
    assert.deepEqual(leftovers(w), [], 'no .aura-update-new.app / .aura-update-old.app left behind')
    assert.equal(fs.existsSync(w.newApp), false)
    assert.match(result.stdout, /updated .*aura\.app/)
    assert.equal(fs.existsSync(path.join(w.updates, 'swap.lock')), false, 'the lock is released')
    if (process.platform !== 'win32') assert.equal(fs.statSync(w.script).mode & 0o777, 0o700)
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

test('the swap waits for aura to exit first', { skip: noShell }, async () => {
  const w = world()
  try {
    // Asynchronously, so this process reaps the stand-in when it exits (a
    // zombie still answers kill -0; the real aura's parent is launchd).
    const running = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 700)'])
    const started = Date.now()
    const helper = spawn('/bin/sh', [w.script, String(running.pid), w.app, w.newApp, w.updates, '0'], {
      env: { PATH: apply.HELPER_PATH },
    })
    let output = ''
    helper.stdout.on('data', (chunk) => (output += chunk))
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(labelOf(w.app), 'old', 'it swapped while aura was still running')
    const status = await new Promise((resolve) => helper.on('close', resolve))
    assert.equal(status, 0, output)
    assert.ok(Date.now() - started >= 600)
    assert.equal(labelOf(w.app), 'new')
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

test('a failure at the last step puts the old version back', { skip: noShell }, () => {
  const w = world()
  const fakeBin = path.join(w.root, 'fakebin')
  try {
    // An mv that refuses only the final rename (the staged copy onto the app's name).
    fs.mkdirSync(fakeBin)
    fs.writeFileSync(
      path.join(fakeBin, 'mv'),
      `#!/bin/sh\ncase "$1" in */.aura-update-new.app) echo "mv: simulated failure" >&2; exit 1 ;; esac\nexec /bin/mv "$@"\n`,
      { mode: 0o755 },
    )
    const result = runSwap(w, [String(deadPid()), w.app, w.newApp, w.updates, '0'], { PATH: `${fakeBin}:${apply.HELPER_PATH}` })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /rolled back/)
    assert.equal(labelOf(w.app), 'old', 'the old version is back in place')
    assert.deepEqual(leftovers(w), [], 'nothing half-applied beside it')
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

test('after a restart, a failed swap reopens the old version (never leaves aura closed)', { skip: noShell }, () => {
  const w = world()
  const fakeBin = path.join(w.root, 'fakebin')
  const openBin = path.join(w.root, 'openbin')
  const opened = path.join(w.root, 'opened.txt')
  try {
    fs.mkdirSync(fakeBin)
    fs.mkdirSync(openBin)
    // The real `open` is never run by tests: this one only writes down what it was asked to open.
    fs.writeFileSync(path.join(openBin, 'open'), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${opened}"\n`, { mode: 0o755 })
    fs.writeFileSync(
      path.join(fakeBin, 'mv'),
      `#!/bin/sh\ncase "$1" in */.aura-update-new.app) exit 1 ;; esac\nexec /bin/mv "$@"\n`,
      { mode: 0o755 },
    )
    const result = runSwap(w, [String(deadPid()), w.app, w.newApp, w.updates, '1'], { PATH: `${fakeBin}:${openBin}:${apply.HELPER_PATH}` })
    assert.equal(result.status, 1)
    assert.equal(labelOf(w.app), 'old')
    assert.equal(fs.readFileSync(opened, 'utf8'), `${w.app}\n`, 'the old version was reopened')

    // And a good swap with a restart opens the new one, once.
    fs.rmSync(opened)
    const w2 = world()
    try {
      const ok = runSwap(w2, [String(deadPid()), w2.app, w2.newApp, w2.updates, '1'], { PATH: `${openBin}:${apply.HELPER_PATH}` })
      assert.equal(ok.status, 0, ok.stdout)
      assert.equal(labelOf(w2.app), 'new')
      assert.equal(fs.readFileSync(opened, 'utf8'), `${w2.app}\n`)
    } finally {
      fs.rmSync(w2.root, { recursive: true, force: true })
    }

    // Refused before aura exited: nothing to reopen (it is still running).
    fs.rmSync(opened)
    const refused = runSwap(w, [String(deadPid()), w.app, '/tmp/elsewhere.app', w.updates, '1'], { PATH: `${openBin}:${apply.HELPER_PATH}` })
    assert.equal(refused.status, 1)
    assert.equal(fs.existsSync(opened), false)
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

test('a failure moving the old one aside changes nothing', { skip: noShell }, () => {
  const w = world()
  const fakeBin = path.join(w.root, 'fakebin')
  try {
    fs.mkdirSync(fakeBin)
    fs.writeFileSync(
      path.join(fakeBin, 'mv'),
      `#!/bin/sh\ncase "$2" in */.aura-update-old.app) exit 1 ;; esac\nexec /bin/mv "$@"\n`,
      { mode: 0o755 },
    )
    const result = runSwap(w, [String(deadPid()), w.app, w.newApp, w.updates, '0'], { PATH: `${fakeBin}:${apply.HELPER_PATH}` })
    assert.equal(result.status, 1)
    assert.equal(labelOf(w.app), 'old')
    assert.deepEqual(leftovers(w), [])
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

test('the swap refuses anything but the running .app and a verified .app in the update folder', { skip: noShell }, () => {
  const w = world()
  try {
    const pid = String(deadPid())
    const elsewhere = makeBundle(path.join(w.root, 'Downloads', 'aura.app'), 'elsewhere')
    const notApp = path.join(w.root, 'Documents')
    fs.mkdirSync(notApp)
    fs.writeFileSync(path.join(notApp, 'keep.txt'), 'mine')
    const link = path.join(w.updates, '1.0.16-abc', 'link.app')
    fs.symlinkSync(w.newApp, link)
    const relative = path.relative(process.cwd(), w.app)

    const refused = [
      [[pid, notApp, w.newApp, w.updates, '0'], 'not an app bundle'],
      [[pid, w.app, elsewhere, w.updates, '0'], 'not in the updates folder'],
      [[pid, w.app, link, w.updates, '0'], 'not an app bundle'],
      [[pid, relative, w.newApp, w.updates, '0'], 'not an app bundle'],
      [[pid, `${w.applications}/../Applications With Spaces/aura.app`, w.newApp, w.updates, '0'], 'not an app bundle'],
      [[pid, w.app, w.app, w.updates, '0'], 'not in the updates folder'],
      [['12; rm -rf /', w.app, w.newApp, w.updates, '0'], 'bad pid'],
      [[pid, w.app, w.newApp, w.updates, 'yes'], 'bad relaunch flag'],
      [[pid, w.app, w.newApp, 'relative/updates', '0'], 'bad updates folder'],
      [[pid, w.app, w.newApp], 'expected 5 arguments'],
    ]
    for (const [args, reason] of refused) {
      const result = runSwap(w, args)
      assert.equal(result.status, 1, `accepted: ${args.join(' | ')}`)
      assert.match(result.stdout, new RegExp(reason), args.join(' | '))
    }
    // Nothing anywhere moved.
    assert.equal(labelOf(w.app), 'old')
    assert.equal(labelOf(w.newApp), 'new')
    assert.equal(labelOf(elsewhere), 'elsewhere')
    assert.equal(fs.readFileSync(path.join(notApp, 'keep.txt'), 'utf8'), 'mine')
    assert.deepEqual(leftovers(w), [])
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

test('a second helper while one runs does nothing', { skip: noShell }, () => {
  const w = world()
  try {
    fs.mkdirSync(path.join(w.updates, 'swap.lock'))
    const result = runSwap(w, [String(deadPid()), w.app, w.newApp, w.updates, '0'])
    assert.equal(result.status, 1)
    assert.match(result.stdout, /another update is running/)
    assert.equal(labelOf(w.app), 'old')
    assert.equal(fs.existsSync(path.join(w.updates, 'swap.lock')), true, "the other helper's lock is not ours to remove")
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

test('leftovers of an earlier attempt beside the app are cleared first', { skip: noShell }, () => {
  const w = world()
  try {
    makeBundle(path.join(w.applications, '.aura-update-new.app'), 'stale new')
    makeBundle(path.join(w.applications, '.aura-update-old.app'), 'stale old')
    const result = runSwap(w, [String(deadPid()), w.app, w.newApp, w.updates, '0'])
    assert.equal(result.status, 0, result.stdout)
    assert.equal(labelOf(w.app), 'new')
    assert.deepEqual(leftovers(w), [])
  } finally {
    fs.rmSync(w.root, { recursive: true, force: true })
  }
})

// ----- the Node side of the macOS path -----------------------------------------

test('the running bundle comes from the executable path, and only that shape', () => {
  assert.equal(apply.macBundleFromExe('/Applications/aura.app/Contents/MacOS/aura'), '/Applications/aura.app')
  assert.equal(apply.macBundleFromExe('/Users/me/Applications/Aura.app/Contents/MacOS/aura'), '/Users/me/Applications/Aura.app')
  for (const exe of [
    '/usr/local/bin/aura',
    '/Applications/aura.app/Contents/Resources/aura',
    '/Applications/aura/Contents/MacOS/aura',
    'Applications/aura.app/Contents/MacOS/aura',
    '/Applications/../aura.app/Contents/MacOS/aura',
    '/.app/Contents/MacOS/aura',
  ]) {
    assert.equal(apply.macBundleFromExe(exe), null, exe)
  }
  assert.match(apply.macInstallProblem('/private/var/folders/x/AppTranslocation/ABC/d/aura.app'), /quarantined/)
  assert.match(apply.macInstallProblem('/nonexistent/aura.app'), /cannot write/)
})

test('the helper command is /bin/sh and plain arguments, nothing else', () => {
  const updates = '/Users/me/Library/Application Support/aura/aura-updates'
  const command = apply.macSwapCommand({
    scriptPath: `${updates}/1.0.16-x/swap-1.sh`,
    pid: 4242,
    app: '/Applications/aura.app',
    newApp: `${updates}/1.0.16-x/app/aura.app`,
    updatesDir: updates,
    relaunch: true,
  })
  assert.deepEqual(command, {
    file: '/bin/sh',
    args: [`${updates}/1.0.16-x/swap-1.sh`, '4242', '/Applications/aura.app', `${updates}/1.0.16-x/app/aura.app`, updates, '1'],
  })
  const base = { scriptPath: `${updates}/s.sh`, pid: 1, app: '/Applications/aura.app', newApp: `${updates}/a/aura.app`, updatesDir: updates, relaunch: false }
  assert.throws(() => apply.macSwapCommand({ ...base, pid: 0 }))
  assert.throws(() => apply.macSwapCommand({ ...base, app: '/Applications' }))
  assert.throws(() => apply.macSwapCommand({ ...base, newApp: '/tmp/evil.app' }))
  assert.throws(() => apply.macSwapCommand({ ...base, newApp: `${updates}/../../evil.app` }))
  assert.throws(() => apply.macSwapCommand({ ...base, scriptPath: '/tmp/s.sh' }))
  assert.deepEqual(apply.helperSpawnOptions(7).env, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' })
  assert.equal(apply.helperSpawnOptions(7).detached, true)
})

test('the unpacked bundle must be aura at the new version, whole and sealed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-bundle-'))
  try {
    const calls = []
    const sealed = async (file, args) => {
      calls.push([file, ...args])
      return { code: 0, stdout: '', stderr: '' }
    }
    const good = makeBundle(path.join(root, 'good', 'aura.app'), 'x')
    assert.equal(await apply.macBundleProblem(good, '1.0.16', sealed), null)
    assert.deepEqual(calls.at(-1), ['/usr/bin/codesign', '--verify', '--deep', '--strict', good])

    assert.match(await apply.macBundleProblem(good, '1.0.17', sealed), /version 1\.0\.16, expected 1\.0\.17/)
    const other = makeBundle(path.join(root, 'other', 'aura.app'), 'x', { id: 'com.evil.app' })
    assert.match(await apply.macBundleProblem(other, '1.0.16', sealed), /identifier com\.evil\.app/)
    const sneaky = makeBundle(path.join(root, 'sneaky', 'aura.app'), 'x', { executable: '../../../bin/sh' })
    assert.match(await apply.macBundleProblem(sneaky, '1.0.16', sealed), /CFBundleExecutable/)
    const noExe = makeBundle(path.join(root, 'noexe', 'aura.app'), 'x')
    fs.rmSync(path.join(noExe, 'Contents', 'MacOS', 'aura'))
    assert.match(await apply.macBundleProblem(noExe, '1.0.16', sealed), /bundle:/)
    const broken = async () => ({ code: 1, stdout: '', stderr: 'a sealed resource is missing or invalid' })
    assert.match(await apply.macBundleProblem(good, '1.0.16', broken), /code seal broken/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the zip must unpack to exactly one .app', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-unzip-'))
  try {
    const into = (name) => {
      const dir = path.join(root, name)
      fs.mkdirSync(dir)
      return dir
    }
    const ditto = (layout) => async (file, args) => {
      assert.equal(file, '/usr/bin/ditto')
      assert.deepEqual(args.slice(0, 2), ['-x', '-k'])
      layout(args[3])
      return { code: 0, stdout: '', stderr: '' }
    }
    const one = into('one')
    assert.equal(await apply.extractMacZip('/x.zip', one, ditto((dir) => makeBundle(path.join(dir, 'aura.app'), 'x'))), path.join(one, 'aura.app'))
    await assert.rejects(
      apply.extractMacZip('/x.zip', into('two'), ditto((dir) => {
        makeBundle(path.join(dir, 'aura.app'), 'x')
        fs.writeFileSync(path.join(dir, 'extra'), '')
      })),
      /2 entries/,
    )
    await assert.rejects(apply.extractMacZip('/x.zip', into('plain'), ditto((dir) => fs.mkdirSync(path.join(dir, 'aura')))), /not hold an \.app/)
    await assert.rejects(apply.extractMacZip('/x.zip', into('fail'), async () => ({ code: 1, stdout: '', stderr: 'bad zip' })), /ditto failed/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ----- Windows and Linux ---------------------------------------------------------

test('the Windows installer runs silently as an update, and reopens aura only on restart', () => {
  assert.deepEqual(apply.windowsInstallerArgs(true), ['--updated', '/S', '--force-run'])
  assert.deepEqual(apply.windowsInstallerArgs(false), ['--updated', '/S'])
})

test('the AppImage is replaced whole, by one rename beside it', { skip: noShell }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aura-appimage-')))
  try {
    const target = path.join(root, 'Aura-linux-x86_64.AppImage')
    fs.writeFileSync(target, 'old', { mode: 0o755 })
    const verified = path.join(root, 'verified')
    fs.writeFileSync(verified, crypto.randomBytes(1000), { mode: 0o600 })

    assert.equal(apply.appImageTarget(target), target)
    assert.equal(apply.appImageTarget(undefined), null)
    assert.equal(apply.appImageTarget('relative/Aura.AppImage'), null)
    assert.equal(apply.appImageTarget(path.join(root, 'missing.AppImage')), null)
    assert.equal(apply.appImageTarget(verified), null, 'not an .AppImage name')

    apply.replaceAppImageSync(target, verified)
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(verified))
    assert.equal(fs.statSync(target).mode & 0o777, 0o755)
    assert.deepEqual(fs.readdirSync(root).sort(), ['Aura-linux-x86_64.AppImage', 'verified'])

    // A failure leaves the old file and no temp file.
    fs.writeFileSync(target, 'old again', { mode: 0o755 })
    assert.throws(() => apply.replaceAppImageSync(target, path.join(root, 'nope')))
    assert.equal(fs.readFileSync(target, 'utf8'), 'old again')
    assert.deepEqual(fs.readdirSync(root).sort(), ['Aura-linux-x86_64.AppImage', 'verified'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
