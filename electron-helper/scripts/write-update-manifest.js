#!/usr/bin/env node
// scripts/write-update-manifest.js
//
// Writes and signs the file aura's updater trusts (app/updateCore.ts). The
// release workflow runs it on the release's files right before uploading them
// (.github/workflows/release-electron-helper.yml, "Sign the update manifest"):
//
//   node electron-helper/scripts/write-update-manifest.js --dir artifacts --version 1.0.16
//
// It writes, into --dir:
//
//   aura-update.json      { schema: 1, product: "aura", version, tag, date,
//                           assets: [{ name, size, sha512 (hex) }, ...] }
//                         for every file in --dir, sorted by name
//   aura-update.json.sig  the Ed25519 signature of exactly those bytes, base64
//
// The private key comes from the AURA_UPDATE_SIGNING_KEY environment variable
// (a GitHub Actions secret: PEM, PKCS8, Ed25519) and is never printed. Before
// signing anything it checks that the key's public half IS the one compiled
// into the app (AURA_UPDATE_PUBLIC_KEY_PEM in app/updateCore.ts): a release
// whose app could not verify its own manifest, or one still carrying the
// placeholder, fails here instead of shipping an updater that silently never
// updates. After signing, it verifies the signature the way the app will.

'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const MANIFEST_ASSET = 'aura-update.json'
const SIGNATURE_ASSET = 'aura-update.json.sig'

/** The files the updater installs from (app/updateCore.ts planFor). A release without one of them is not signed. */
const REQUIRED_ASSETS = [
  'Aura-mac-arm64.zip',
  'Aura-mac-x64.zip',
  'Aura-win-x64.exe',
  'Aura-win-ia32.exe',
  'Aura-linux-x86_64.AppImage',
]

const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PLAIN_VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
/** The same cap as the app's MAX_UPDATE_BYTES. */
const MAX_ASSET_BYTES = 300 * 1024 * 1024

const DEFAULT_PUBLIC_KEY_SOURCE = path.join(__dirname, '..', 'app', 'updateCore.ts')

/** size + sha512 (hex) of one file, streamed. */
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512')
    let size = 0
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => {
      size += chunk.length
      hash.update(chunk)
    })
    stream.on('error', reject)
    stream.on('end', () => resolve({ size, sha512: hash.digest('hex') }))
  })
}

/** The manifest object for every file in `dir` (but the manifest and its signature). */
async function buildManifest({ dir, version, date }) {
  if (!PLAIN_VERSION.test(String(version))) throw new Error(`not a release version: "${version}"`)
  const names = fs
    .readdirSync(dir)
    .filter((name) => name !== MANIFEST_ASSET && name !== SIGNATURE_ASSET)
    .sort()
  const assets = []
  for (const name of names) {
    if (!ASSET_NAME.test(name) || name.includes('..')) throw new Error(`refusing an odd file name: ${JSON.stringify(name)}`)
    const full = path.join(dir, name)
    const stat = fs.lstatSync(full)
    if (!stat.isFile()) throw new Error(`not a regular file: ${name}`)
    if (stat.size <= 0 || stat.size > MAX_ASSET_BYTES) throw new Error(`${name} is ${stat.size} bytes`)
    const { size, sha512 } = await hashFile(full)
    assets.push({ name, size, sha512 })
  }
  const missing = REQUIRED_ASSETS.filter((name) => !assets.some((a) => a.name === name))
  if (missing.length) throw new Error(`missing from ${dir}: ${missing.join(', ')}`)
  return {
    schema: 1,
    product: 'aura',
    version,
    tag: `v${version}`,
    date: (date || new Date()).toISOString(),
    assets,
  }
}

/** AURA_UPDATE_PUBLIC_KEY_PEM's value in app/updateCore.ts, or null. */
function embeddedPublicKeyPem(sourceText) {
  const m = /export const AURA_UPDATE_PUBLIC_KEY_PEM = `([^`]*)`/.exec(sourceText)
  return m ? m[1] : null
}

/** A secret pasted as one line with literal "\n"s still reads as PEM. */
function normalizePem(pem) {
  const text = String(pem || '').trim()
  return text.includes('\n') ? text : text.replace(/\\n/g, '\n')
}

/**
 * The private key, after checking it is Ed25519 and that its public half is
 * exactly `publicPem`. Throws with a message that never contains key material.
 */
function signingKeyMatching(privatePem, publicPem) {
  if (!privatePem || !String(privatePem).trim()) {
    throw new Error('AURA_UPDATE_SIGNING_KEY is empty: set the GitHub Actions secret (see electron-helper/BUILD.md)')
  }
  let privateKey
  try {
    privateKey = crypto.createPrivateKey(normalizePem(privatePem))
  } catch {
    throw new Error('AURA_UPDATE_SIGNING_KEY is not a PEM private key')
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('AURA_UPDATE_SIGNING_KEY is not an Ed25519 key')

  let embedded
  try {
    embedded = crypto.createPublicKey(publicPem || '')
  } catch {
    throw new Error(
      'AURA_UPDATE_PUBLIC_KEY_PEM in app/updateCore.ts is not a key (still the placeholder?): the app could never verify this release',
    )
  }
  const derived = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  const compiled = embedded.export({ type: 'spki', format: 'der' })
  if (!derived.equals(compiled)) {
    throw new Error('AURA_UPDATE_SIGNING_KEY does not match AURA_UPDATE_PUBLIC_KEY_PEM in app/updateCore.ts')
  }
  return privateKey
}

function sign(bytes, privateKey) {
  return crypto.sign(null, bytes, privateKey).toString('base64')
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) throw new Error(`unexpected argument: ${key}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${key} needs a value`)
    args[key.slice(2)] = value
    i++
  }
  return args
}

async function main(argv, env, out = console) {
  const args = parseArgs(argv)
  const dir = args.dir
  const version = args.version
  if (!dir) throw new Error('--dir is required')
  if (!version) throw new Error('--version is required')
  const source = fs.readFileSync(args['public-key-source'] || DEFAULT_PUBLIC_KEY_SOURCE, 'utf8')
  const publicPem = embeddedPublicKeyPem(source)
  const privateKey = signingKeyMatching(env.AURA_UPDATE_SIGNING_KEY, publicPem)

  const manifest = await buildManifest({ dir, version })
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  const signature = sign(bytes, privateKey)

  // Verified the way the app does it, with the compiled-in key, before anything is written.
  if (!crypto.verify(null, bytes, crypto.createPublicKey(publicPem), Buffer.from(signature, 'base64'))) {
    throw new Error('the new signature does not verify')
  }

  fs.writeFileSync(path.join(dir, MANIFEST_ASSET), bytes)
  fs.writeFileSync(path.join(dir, SIGNATURE_ASSET), signature + '\n')
  out.log(`Signed ${MANIFEST_ASSET} for ${manifest.tag}: ${manifest.assets.length} files`)
  for (const asset of manifest.assets) out.log(`  ${asset.name}  ${asset.size}  sha512:${asset.sha512.slice(0, 16)}…`)
  return manifest
}

module.exports = {
  MANIFEST_ASSET,
  SIGNATURE_ASSET,
  REQUIRED_ASSETS,
  buildManifest,
  embeddedPublicKeyPem,
  signingKeyMatching,
  sign,
  main,
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).catch((error) => {
    console.error(`::error::${error.message}`)
    process.exit(1)
  })
}
