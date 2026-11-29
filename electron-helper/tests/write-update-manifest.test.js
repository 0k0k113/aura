// tests/write-update-manifest.test.js
//
// The release workflow's signing step (scripts/write-update-manifest.js): it
// lists every release file's size and sha512, signs the exact bytes, and the
// app's own verifier accepts the result. It refuses to sign with no key, with
// a key whose public half is not the one compiled into the app (the
// placeholder included), or for a release missing a file the updater needs.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const script = require('../scripts/write-update-manifest')
const core = require('../dist/updateCore')

function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  return {
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }
}

/** A release folder with every file the updater needs, plus a DMG and a deb. */
function releaseDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-manifest-'))
  for (const name of [...script.REQUIRED_ASSETS, 'Aura-mac-arm64.dmg', 'Aura-linux-amd64.deb']) {
    fs.writeFileSync(path.join(dir, name), crypto.randomBytes(1000 + name.length))
  }
  return dir
}

/** A stand-in for app/updateCore.ts carrying `pem` as its constant. */
function sourceWith(dir, pem) {
  const file = path.join(dir, '..', `${path.basename(dir)}-updateCore.ts`)
  fs.writeFileSync(file, `// test\nexport const AURA_UPDATE_PUBLIC_KEY_PEM = \`${pem}\`\n`)
  return file
}

const quiet = { log() {} }

test('writes a manifest of every file and a signature the app accepts', async () => {
  const dir = releaseDir()
  const keys = keyPair()
  const source = sourceWith(dir, keys.publicPem)
  try {
    await script.main(['--dir', dir, '--version', '1.0.16', '--public-key-source', source], { AURA_UPDATE_SIGNING_KEY: keys.privatePem }, quiet)
    const bytes = fs.readFileSync(path.join(dir, 'aura-update.json'))
    const sig = fs.readFileSync(path.join(dir, 'aura-update.json.sig'))

    const verified = core.verifyManifest(bytes, sig, keys.publicPem)
    assert.equal(verified.ok, true, verified.reason)
    const manifest = verified.value
    assert.equal(manifest.version, '1.0.16')
    assert.equal(manifest.tag, 'v1.0.16')
    const names = fs.readdirSync(dir).filter((n) => !n.startsWith('aura-update.json')).sort()
    assert.deepEqual(manifest.assets.map((a) => a.name), names)
    for (const asset of manifest.assets) {
      const content = fs.readFileSync(path.join(dir, asset.name))
      assert.equal(asset.size, content.length)
      assert.equal(asset.sha512, crypto.createHash('sha512').update(content).digest('hex'))
    }
    // A run again (the workflow re-run path) replaces both, never lists them as assets.
    await script.main(['--dir', dir, '--version', '1.0.16', '--public-key-source', source], { AURA_UPDATE_SIGNING_KEY: keys.privatePem }, quiet)
    const again = JSON.parse(fs.readFileSync(path.join(dir, 'aura-update.json'), 'utf8'))
    assert.ok(!again.assets.some((a) => a.name.startsWith('aura-update.json')))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(source, { force: true })
  }
})

test('the key may arrive as one line with \\n in it (a pasted secret)', async () => {
  const dir = releaseDir()
  const keys = keyPair()
  const source = sourceWith(dir, keys.publicPem)
  try {
    const oneLine = keys.privatePem.trim().replace(/\n/g, '\\n')
    await script.main(['--dir', dir, '--version', '1.0.16', '--public-key-source', source], { AURA_UPDATE_SIGNING_KEY: oneLine }, quiet)
    assert.ok(fs.existsSync(path.join(dir, 'aura-update.json.sig')))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(source, { force: true })
  }
})

test('refuses to sign without a key, or with one the app would not accept', async () => {
  const dir = releaseDir()
  const ours = keyPair()
  const theirs = keyPair()
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
  const matching = sourceWith(dir, ours.publicPem)
  const placeholder = path.join(path.dirname(dir), `${path.basename(dir)}-placeholder.ts`)
  fs.copyFileSync(path.join(__dirname, '..', 'app', 'updateCore.ts'), placeholder)
  try {
    const run = (source, key) =>
      script.main(['--dir', dir, '--version', '1.0.16', '--public-key-source', source], { AURA_UPDATE_SIGNING_KEY: key }, quiet)

    await assert.rejects(run(matching, undefined), /AURA_UPDATE_SIGNING_KEY is empty/)
    await assert.rejects(run(matching, '   '), /AURA_UPDATE_SIGNING_KEY is empty/)
    await assert.rejects(run(matching, 'not a key'), /not a PEM private key/)
    await assert.rejects(run(matching, rsa), /not an Ed25519 key/)
    await assert.rejects(run(matching, theirs.privatePem), /does not match AURA_UPDATE_PUBLIC_KEY_PEM/)
    if (fs.readFileSync(placeholder, 'utf8').includes('PLACEHOLDER')) {
      await assert.rejects(run(placeholder, ours.privatePem), /still the placeholder/)
    }
    assert.equal(fs.existsSync(path.join(dir, 'aura-update.json')), false, 'nothing written after a refusal')
    assert.equal(fs.existsSync(path.join(dir, 'aura-update.json.sig')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(matching, { force: true })
    fs.rmSync(placeholder, { force: true })
  }
})

test("the error messages never carry the key", async () => {
  const dir = releaseDir()
  const keys = keyPair()
  const other = keyPair()
  const source = sourceWith(dir, keys.publicPem)
  try {
    const error = await script
      .main(['--dir', dir, '--version', '1.0.16', '--public-key-source', source], { AURA_UPDATE_SIGNING_KEY: other.privatePem }, quiet)
      .catch((e) => e)
    assert.ok(error instanceof Error)
    const body = other.privatePem.split('\n')[1]
    assert.ok(!error.message.includes(body), 'the private key is in the error')
    assert.ok(!error.message.includes('PRIVATE KEY'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(source, { force: true })
  }
})

test('refuses a release missing a file the updater installs, or a bad version', async () => {
  const keys = keyPair()
  for (const missing of script.REQUIRED_ASSETS) {
    const dir = releaseDir()
    fs.rmSync(path.join(dir, missing))
    const source = sourceWith(dir, keys.publicPem)
    try {
      await assert.rejects(
        script.main(['--dir', dir, '--version', '1.0.16', '--public-key-source', source], { AURA_UPDATE_SIGNING_KEY: keys.privatePem }, quiet),
        new RegExp(`missing from .*${missing.replace(/\./g, '\\.')}`),
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(source, { force: true })
    }
  }
  const dir = releaseDir()
  try {
    for (const version of ['v1.0.16', '1.0.16-beta.1', '1.0', '']) {
      await assert.rejects(script.buildManifest({ dir, version }), /release version|required/)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses odd file names and anything but plain files', async () => {
  for (const make of [
    (dir) => fs.writeFileSync(path.join(dir, 'has space.zip'), 'x'),
    (dir) => fs.mkdirSync(path.join(dir, 'a-folder')),
    (dir) => fs.symlinkSync(path.join(dir, 'Aura-mac-x64.zip'), path.join(dir, 'link.zip')),
  ]) {
    const dir = releaseDir()
    try {
      make(dir)
      await assert.rejects(script.buildManifest({ dir, version: '1.0.16' }), /odd file name|not a regular file/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('finds the public key constant in the real app source', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'app', 'updateCore.ts'), 'utf8')
  const pem = script.embeddedPublicKeyPem(source)
  assert.equal(pem, core.AURA_UPDATE_PUBLIC_KEY_PEM)
})
