// tests/update-core.test.js
//
// What aura's updater trusts (app/updateCore.ts): a manifest only with a valid
// Ed25519 signature by the compiled-in key over its exact bytes, a file only
// at the manifest's size and sha512, a version only when strictly newer and
// plain X.Y.Z, a URL only on GitHub's hosts for this repository, and one asset
// per platform and architecture.

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const core = require('../dist/updateCore')

function keyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  return { publicPem: publicKey.export({ type: 'spki', format: 'pem' }), privateKey }
}

function manifestObject(overrides = {}) {
  return {
    schema: 1,
    product: 'aura',
    version: '1.0.16',
    tag: 'v1.0.16',
    date: '2026-11-29T01:00:00.000Z',
    assets: [
      { name: 'Aura-mac-arm64.zip', size: 92216952, sha512: 'a'.repeat(128) },
      { name: 'Aura-win-x64.exe', size: 77865987, sha512: 'b'.repeat(128) },
    ],
    ...overrides,
  }
}

function signed(object, privateKey) {
  const bytes = Buffer.from(JSON.stringify(object, null, 2) + '\n')
  const sig = Buffer.from(crypto.sign(null, bytes, privateKey).toString('base64') + '\n')
  return { bytes, sig }
}

// ----- the signed manifest ---------------------------------------------------

test('a manifest signed by the right key verifies', () => {
  const { publicPem, privateKey } = keyPair()
  const { bytes, sig } = signed(manifestObject(), privateKey)
  const result = core.verifyManifest(bytes, sig, publicPem)
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.value.version, '1.0.16')
  assert.equal(core.manifestAsset(result.value, 'Aura-win-x64.exe').size, 77865987)
  assert.equal(core.manifestAsset(result.value, 'Aura-linux-x86_64.AppImage'), null)
})

test('a bad signature is refused', () => {
  const { publicPem, privateKey } = keyPair()
  const { bytes, sig } = signed(manifestObject(), privateKey)
  const raw = Buffer.from(sig.toString().trim(), 'base64')
  raw[10] ^= 0x01
  const result = core.verifyManifest(bytes, Buffer.from(raw.toString('base64')), publicPem)
  assert.equal(result.ok, false)
  assert.match(result.reason, /signature/)
  // Not base64, the wrong length, empty.
  for (const junk of ['not base64 !!', Buffer.alloc(32).toString('base64'), '']) {
    assert.equal(core.verifyManifest(bytes, Buffer.from(junk), publicPem).ok, false)
  }
})

test('a signature by another key is refused', () => {
  const ours = keyPair()
  const theirs = keyPair()
  const { bytes, sig } = signed(manifestObject(), theirs.privateKey)
  const result = core.verifyManifest(bytes, sig, ours.publicPem)
  assert.equal(result.ok, false)
  assert.match(result.reason, /does not match/)
})

test('changing any field after signing is refused', () => {
  const { publicPem, privateKey } = keyPair()
  const { bytes, sig } = signed(manifestObject(), privateKey)
  for (const [from, to] of [
    ['92216952', '92216953'],
    ['"1.0.16"', '"1.0.61"'],
    ['a'.repeat(128), 'c'.repeat(128)],
    ['Aura-win-x64.exe', 'Aura-win-x86.exe'],
  ]) {
    const tampered = Buffer.from(bytes.toString().replace(from, to))
    assert.notDeepEqual(tampered, bytes)
    assert.equal(core.verifyManifest(tampered, sig, publicPem).ok, false, `${from} -> ${to} slipped through`)
  }
  // Even whitespace: the signature is over the exact bytes.
  assert.equal(core.verifyManifest(Buffer.from(bytes.toString() + ' '), sig, publicPem).ok, false)
})

test('the placeholder key, or no key, means no update at all', () => {
  const { privateKey } = keyPair()
  const { bytes, sig } = signed(manifestObject(), privateKey)
  for (const pem of ['', 'garbage', '-----BEGIN PUBLIC KEY-----\nPLACEHOLDER\n-----END PUBLIC KEY-----\n']) {
    const result = core.verifyManifest(bytes, sig, pem)
    assert.equal(result.ok, false)
    assert.match(result.reason, /no update public key/)
  }
  // An RSA key is a key, but not the kind the manifest is signed with.
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' })
  assert.equal(core.updatePublicKey(rsa), null)
})

test('the compiled-in key is the marked placeholder or a real Ed25519 public key', () => {
  const pem = core.AURA_UPDATE_PUBLIC_KEY_PEM
  if (pem.includes('PLACEHOLDER')) assert.equal(core.updatePublicKey(pem), null)
  else assert.notEqual(core.updatePublicKey(pem), null, 'AURA_UPDATE_PUBLIC_KEY_PEM is not an Ed25519 public key (SPKI PEM)')
})

test('a correctly signed manifest of the wrong shape is still refused', () => {
  const { publicPem, privateKey } = keyPair()
  const bad = [
    manifestObject({ schema: 2 }),
    manifestObject({ product: 'evil' }),
    manifestObject({ version: '1.0.16-beta.1', tag: 'v1.0.16-beta.1' }),
    manifestObject({ tag: 'v1.0.17' }),
    manifestObject({ date: 'yesterday' }),
    manifestObject({ assets: [] }),
    manifestObject({ assets: [{ name: '../../etc/passwd', size: 1, sha512: 'a'.repeat(128) }] }),
    manifestObject({ assets: [{ name: 'a.zip', size: 0, sha512: 'a'.repeat(128) }] }),
    manifestObject({ assets: [{ name: 'a.zip', size: 301 * 1024 * 1024, sha512: 'a'.repeat(128) }] }),
    manifestObject({ assets: [{ name: 'a.zip', size: 1, sha512: 'A'.repeat(128) }] }),
    manifestObject({ assets: [{ name: 'a.zip', size: 1, sha512: 'a'.repeat(127) }] }),
    manifestObject({
      assets: [
        { name: 'a.zip', size: 1, sha512: 'a'.repeat(128) },
        { name: 'a.zip', size: 2, sha512: 'b'.repeat(128) },
      ],
    }),
  ]
  for (const object of bad) {
    const { bytes, sig } = signed(object, privateKey)
    assert.equal(core.verifyManifest(bytes, sig, publicPem).ok, false, JSON.stringify(object).slice(0, 120))
  }
  // A field a later manifest might add is ignored, not fatal.
  const { bytes, sig } = signed(manifestObject({ notes: 'hello' }), privateKey)
  assert.equal(core.verifyManifest(bytes, sig, publicPem).ok, true)
})

// ----- sizes and digests -----------------------------------------------------

test('a file is used only at the manifest size and sha512', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-core-'))
  try {
    const file = path.join(dir, 'Aura-win-x64.exe')
    const content = Buffer.from('the installer bytes '.repeat(1000))
    fs.writeFileSync(file, content)
    const sha512 = crypto.createHash('sha512').update(content).digest('hex')
    const good = { name: 'Aura-win-x64.exe', size: content.length, sha512 }

    assert.equal(await core.fileProblem(file, good), null)
    assert.equal(core.fileProblemSync(file, good), null)

    assert.match(await core.fileProblem(file, { ...good, size: content.length + 1 }), /bytes, expected/)
    assert.match(core.fileProblemSync(file, { ...good, size: content.length - 1 }), /bytes, expected/)
    assert.match(await core.fileProblem(file, { ...good, sha512: 'f'.repeat(128) }), /sha512/)
    assert.match(core.fileProblemSync(file, { ...good, sha512: 'f'.repeat(128) }), /sha512/)

    // Same bytes count, one byte different.
    const flipped = Buffer.from(content)
    flipped[5] ^= 1
    fs.writeFileSync(file, flipped)
    assert.match(await core.fileProblem(file, good), /sha512/)

    // A link to the right bytes is not the file.
    const real = path.join(dir, 'real.exe')
    fs.writeFileSync(real, content)
    const link = path.join(dir, 'link.exe')
    fs.symlinkSync(real, link)
    assert.match(await core.fileProblem(link, good), /regular file/)
    assert.match(core.fileProblemSync(link, good), /regular file/)
    assert.match(await core.fileProblem(path.join(dir, 'missing'), good), /missing/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ----- versions: never a downgrade -------------------------------------------

test('only a strictly greater plain version counts', () => {
  assert.equal(core.isStrictlyNewer('1.0.16', '1.0.15'), true)
  assert.equal(core.isStrictlyNewer('1.1.0', '1.0.99'), true)
  assert.equal(core.isStrictlyNewer('2.0.0', '1.9.9'), true)
  assert.equal(core.isStrictlyNewer('1.0.10', '1.0.9'), true, 'numeric, not string, order')

  assert.equal(core.isStrictlyNewer('1.0.15', '1.0.15'), false, 'the same version')
  assert.equal(core.isStrictlyNewer('1.0.14', '1.0.15'), false, 'a downgrade')
  assert.equal(core.isStrictlyNewer('1.0.9', '1.0.10'), false)
  assert.equal(core.isStrictlyNewer('1.0.17-beta.1', '1.0.15'), false, 'a prerelease')
  assert.equal(core.isStrictlyNewer('1.0.17+build', '1.0.15'), false)
  assert.equal(core.isStrictlyNewer('v1.0.17', '1.0.15'), false, 'a tag is not a version')
  assert.equal(core.isStrictlyNewer('01.0.17', '1.0.15'), false)
  assert.equal(core.isStrictlyNewer('1.0.17', 'dev'), false)
  assert.equal(core.isStrictlyNewer(null, '1.0.15'), false)
  assert.equal(core.isStrictlyNewer('9999999.0.0', '1.0.0'), false, 'absurd numbers are not versions')

  assert.equal(core.versionFromTag('v1.0.16'), '1.0.16')
  for (const tag of ['1.0.16', 'v1.0.16-rc.1', 'v1.0', 'v1.0.16.1', 'v1.0.16 ', 'latest', null]) {
    assert.equal(core.versionFromTag(tag), null, String(tag))
  }
})

test("GitHub's latest-release answer: drafts and prereleases are ignored", () => {
  const body = {
    tag_name: 'v1.0.16',
    draft: false,
    prerelease: false,
    assets: [{ name: 'aura-update.json' }, { name: 'Aura-mac-arm64.zip' }, { name: '../evil' }, { nope: 1 }, null],
  }
  const ok = core.parseLatestRelease(body)
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value, { tag: 'v1.0.16', version: '1.0.16', assets: ['aura-update.json', 'Aura-mac-arm64.zip'] })
  assert.equal(core.parseLatestRelease({ ...body, draft: true }).ok, false)
  assert.equal(core.parseLatestRelease({ ...body, prerelease: true }).ok, false)
  assert.equal(core.parseLatestRelease({ ...body, tag_name: 'v1.0.17-beta.1' }).ok, false)
  assert.equal(core.parseLatestRelease({ ...body, tag_name: 'v1.0.17$(id)' }).ok, false)
  assert.equal(core.parseLatestRelease(null).ok, false)
})

// ----- where requests may go ---------------------------------------------------

test('only GitHub, only https, only this repository', () => {
  const allowed = [
    'https://api.github.com/repos/0k0k113/aura/releases/latest',
    'https://github.com/0k0k113/aura/releases/download/v1.0.16/Aura-mac-arm64.zip',
    'https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/2?X-Amz-Signature=abc',
    'https://release-assets.githubusercontent.com/github-production-release-asset/1097353987/5f07?sp=r&sig=x',
    'https://GitHub.com/0k0k113/aura/releases/download/v1.0.16/Aura-win-x64.exe',
    'https://github.com:443/0k0k113/aura/releases/download/v1.0.16/Aura-win-x64.exe',
  ]
  for (const url of allowed) assert.equal(core.updateUrlProblem(url), null, url)

  const refused = [
    'http://github.com/0k0k113/aura/releases/download/v1.0.16/Aura-mac-arm64.zip',
    'https://evil.example/0k0k113/aura/releases/download/v1.0.16/Aura-mac-arm64.zip',
    'https://github.com.evil.example/0k0k113/aura/releases/download/v1.0.16/x',
    'https://evilgithub.com/0k0k113/aura/releases/download/v1.0.16/x',
    'https://raw.githubusercontent.com/0k0k113/aura/main/x',
    'https://github.com/someone-else/aura/releases/download/v1.0.16/Aura-mac-arm64.zip',
    'https://github.com/0k0k113/aura/archive/refs/heads/main.zip',
    'https://api.github.com/repos/someone-else/aura/releases/latest',
    'https://api.github.com/repos/0k0k113/aura/releases',
    'https://user:pass@github.com/0k0k113/aura/releases/download/v1.0.16/x',
    'https://github.com:8443/0k0k113/aura/releases/download/v1.0.16/x',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
  ]
  for (const url of refused) assert.notEqual(core.updateUrlProblem(url), null, url)
})

test('download URLs are built from fixed parts', () => {
  assert.equal(
    core.releaseAssetUrl('v1.0.16', 'Aura-mac-arm64.zip'),
    'https://github.com/0k0k113/aura/releases/download/v1.0.16/Aura-mac-arm64.zip',
  )
  assert.throws(() => core.releaseAssetUrl('v1.0.16/../../x', 'a.zip'))
  assert.throws(() => core.releaseAssetUrl('v1.0.16', '../a.zip'))
  assert.throws(() => core.releaseAssetUrl('v1.0.16', 'a/b.zip'))
})

// ----- which file each copy updates from ---------------------------------------

test('each platform and architecture takes its own file', () => {
  const install = (asset, kind) => ({ mode: 'install', kind, asset })
  assert.deepEqual(core.planFor('darwin', 'arm64', {}), install('Aura-mac-arm64.zip', 'mac-zip'))
  assert.deepEqual(core.planFor('darwin', 'x64', {}), install('Aura-mac-x64.zip', 'mac-zip'))
  assert.deepEqual(core.planFor('win32', 'x64', {}), install('Aura-win-x64.exe', 'windows-installer'))
  assert.deepEqual(core.planFor('win32', 'ia32', {}), install('Aura-win-ia32.exe', 'windows-installer'))
  assert.deepEqual(
    core.planFor('linux', 'x64', { APPIMAGE: '/home/me/Aura-linux-x86_64.AppImage' }),
    install('Aura-linux-x86_64.AppImage', 'appimage'),
  )

  // Never the bundle-everything Aura-win.exe, never a DMG.
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['win32', 'ia32']]) {
    const plan = core.planFor(platform, arch, {})
    assert.notEqual(plan.asset, 'Aura-win.exe')
    assert.ok(!String(plan.asset).endsWith('.dmg'))
  }

  // Copies that cannot replace themselves are told, never updated.
  for (const [platform, arch, env] of [
    ['linux', 'x64', {}],
    ['linux', 'arm64', { APPIMAGE: '/x/a.AppImage' }],
    ['win32', 'x64', { PORTABLE_EXECUTABLE_FILE: 'C:\\Users\\me\\Downloads\\aura.exe' }],
    ['win32', 'arm64', {}],
    ['darwin', 'ia32', {}],
    ['freebsd', 'x64', {}],
  ]) {
    assert.equal(core.planFor(platform, arch, env).mode, 'notify', `${platform} ${arch}`)
  }
})
