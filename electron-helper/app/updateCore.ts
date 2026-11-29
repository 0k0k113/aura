// app/updateCore.ts
//
// aura updates itself (1.0.16). The owner, 2026-11-28: "it should install &
// replace the old version like a normal enterprise app". This file is the part
// of the updater that decides what to trust. It has no Electron in it, so
// tests/update-core.test.js pins every rule directly.
//
// ── Why not electron-updater ─────────────────────────────────────────────────
// macOS builds are ad-hoc signed (scripts/adhoc-sign.js): there is no Apple
// Developer ID, so the designated requirement changes with every build and
// Squirrel.Mac (electron-updater's macOS path) refuses every update. Windows
// alone could use it, but its trust model is a latest.yml uploaded beside the
// installer, unsigned, plus Authenticode, which these builds do not have. One
// path for every platform, with one check that matters (below), is less code
// to trust than a dependency with two.
//
// ── What is trusted, and why ─────────────────────────────────────────────────
// An updater is the classic way to hijack an app, so nothing about an update
// comes from the website, a deep link or the page (IPC can only ask "check
// now", "restart to update" and "what's the state"). It all comes from fixed
// GitHub URLs for 0k0k113/aura, and none of it is believed because of where it
// came from:
//
//   * The release workflow writes aura-update.json (version, date, and each
//     asset's name, size and sha512) and signs it with an Ed25519 key that
//     lives only in a GitHub Actions secret (scripts/write-update-manifest.js).
//     The app holds the PUBLIC key below and verifies the signature over the
//     exact bytes it downloaded, before parsing them.
//   * A downloaded file is used only when its size and sha512 are the ones
//     the signed manifest names.
//   * Only a strictly greater X.Y.Z than the running version is installed:
//     never a downgrade, never a prerelease or a draft.
//
// So a GitHub account takeover, a tampered asset, a hostile network or a
// replayed old release all end the same way: no update, and one log line.

import * as crypto from 'crypto'
import * as fs from 'fs'

// ---------------------------------------------------------------------------
// The release signing key's PUBLIC half (Ed25519, SPKI PEM), made 2026-11-29
// for the AURA_UPDATE_SIGNING_KEY secret (electron-helper/BUILD.md, "Signing
// updates"). The release workflow refuses to sign with any other key, and the
// app installs nothing this key did not sign.
// ---------------------------------------------------------------------------
export const AURA_UPDATE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAIe7oZ9jVeRUEWQHF9sCvOm5+7g746cOy6vsq8KAkyFA=
-----END PUBLIC KEY-----
`

/** The Ed25519 key in `pem`, or null when it is not one (the placeholder included). */
export function updatePublicKey(pem: string): crypto.KeyObject | null {
  try {
    const key = crypto.createPublicKey(pem)
    return key.asymmetricKeyType === 'ed25519' ? key : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Where updates come from. Fixed, never taken from anything at run time.
// ---------------------------------------------------------------------------

export const UPDATE_REPO = '0k0k113/aura'
export const LATEST_RELEASE_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`
/** What "open the download page" opens, for installs that cannot replace themselves. */
export const RELEASES_PAGE = `https://github.com/${UPDATE_REPO}/releases/latest`
const DOWNLOAD_PATH_PREFIX = `/${UPDATE_REPO}/releases/download/`

export const MANIFEST_ASSET = 'aura-update.json'
export const SIGNATURE_ASSET = 'aura-update.json.sig'

/**
 * Every host an update request may touch. github.com answers a release
 * download with a redirect to GitHub's storage, which has been
 * objects.githubusercontent.com and is release-assets.githubusercontent.com
 * now. Nothing else, at any hop.
 */
export const ALLOWED_UPDATE_HOSTS: ReadonlySet<string> = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])

/** No asset is bigger than this, whatever a manifest says (the largest today is ~150 MB). */
export const MAX_UPDATE_BYTES = 300 * 1024 * 1024
export const MAX_MANIFEST_BYTES = 64 * 1024
export const MAX_SIGNATURE_BYTES = 1024
export const MAX_RELEASE_JSON_BYTES = 2 * 1024 * 1024

/**
 * Why `raw` may not be fetched, or null when it may: https on the default
 * port, no credentials, an allowed host, and on GitHub's own hosts only this
 * repository's latest-release API and its release downloads.
 */
export function updateUrlProblem(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'not a URL'
  }
  if (url.protocol !== 'https:') return `not https (${url.protocol})`
  if (url.username || url.password) return 'credentials in the URL'
  if (url.port !== '' && url.port !== '443') return `port ${url.port}`
  const host = url.hostname.toLowerCase()
  if (!ALLOWED_UPDATE_HOSTS.has(host)) return `host not allowed: ${host}`
  if (host === 'api.github.com' && url.pathname !== `/repos/${UPDATE_REPO}/releases/latest`) {
    return 'not the latest-release API'
  }
  if (host === 'github.com' && !url.pathname.startsWith(DOWNLOAD_PATH_PREFIX)) return 'not a release download'
  return null
}

/** The download URL of one asset of one release, built from fixed parts. */
export function releaseAssetUrl(tag: string, name: string): string {
  if (!versionFromTag(tag)) throw new Error(`not a release tag: ${tag}`)
  if (!isAssetName(name)) throw new Error(`not an asset name: ${name}`)
  return `https://github.com${DOWNLOAD_PATH_PREFIX}${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
}

const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isAssetName(name: unknown): name is string {
  return typeof name === 'string' && ASSET_NAME.test(name) && !name.includes('..')
}

// ---------------------------------------------------------------------------
// Versions. Only plain X.Y.Z counts: a prerelease ("1.0.17-beta.1") or a
// build suffix is not a version this updater installs.
// ---------------------------------------------------------------------------

export type Version = [number, number, number]

const PLAIN_VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/

export function parseVersion(value: unknown): Version | null {
  if (typeof value !== 'string') return null
  const m = PLAIN_VERSION.exec(value)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** "v1.0.16" -> "1.0.16"; null for anything else (a prerelease tag included). */
export function versionFromTag(tag: unknown): string | null {
  if (typeof tag !== 'string' || !tag.startsWith('v')) return null
  const version = tag.slice(1)
  return parseVersion(version) ? version : null
}

export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

/** True only when `candidate` is a plain version strictly greater than `running`. */
export function isStrictlyNewer(candidate: unknown, running: unknown): boolean {
  const c = parseVersion(candidate)
  const r = parseVersion(running)
  return !!c && !!r && compareVersions(c, r) > 0
}

// ---------------------------------------------------------------------------
// GitHub's latest-release answer: only the tag and the asset names are used.
// The asset URLs in it are ignored; downloads are built by releaseAssetUrl.
// ---------------------------------------------------------------------------

export interface LatestRelease {
  tag: string
  version: string
  assets: string[]
}

export type Checked<T> = { ok: true; value: T } | { ok: false; reason: string }

export function parseLatestRelease(body: unknown): Checked<LatestRelease> {
  if (!body || typeof body !== 'object') return { ok: false, reason: 'release: not an object' }
  const release = body as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown }
  if (release.draft === true) return { ok: false, reason: 'release: a draft' }
  if (release.prerelease === true) return { ok: false, reason: 'release: a prerelease' }
  const version = versionFromTag(release.tag_name)
  if (!version) return { ok: false, reason: 'release: not a plain vX.Y.Z tag' }
  const assets: string[] = []
  if (Array.isArray(release.assets)) {
    for (const asset of release.assets.slice(0, 200)) {
      const name = (asset as { name?: unknown } | null)?.name
      if (isAssetName(name)) assets.push(name)
    }
  }
  return { ok: true, value: { tag: release.tag_name as string, version, assets } }
}

// ---------------------------------------------------------------------------
// Which file this copy of aura updates from, and how it installs it.
// ---------------------------------------------------------------------------

export type InstallKind = 'mac-zip' | 'windows-installer' | 'appimage'

export type UpdatePlan =
  | { mode: 'install'; kind: InstallKind; asset: string }
  | { mode: 'notify'; reason: string }

export function planFor(platform: string, arch: string, env: { APPIMAGE?: string; PORTABLE_EXECUTABLE_FILE?: string }): UpdatePlan {
  if (platform === 'darwin') {
    if (arch === 'arm64') return { mode: 'install', kind: 'mac-zip', asset: 'Aura-mac-arm64.zip' }
    if (arch === 'x64') return { mode: 'install', kind: 'mac-zip', asset: 'Aura-mac-x64.zip' }
    return { mode: 'notify', reason: `no macOS build for ${arch}` }
  }
  if (platform === 'win32') {
    // A portable copy (before 1.0.8) runs from wherever it was saved; the
    // installer would put a second aura beside it rather than replace it.
    if (env.PORTABLE_EXECUTABLE_FILE) return { mode: 'notify', reason: 'a portable copy' }
    if (arch === 'x64') return { mode: 'install', kind: 'windows-installer', asset: 'Aura-win-x64.exe' }
    if (arch === 'ia32') return { mode: 'install', kind: 'windows-installer', asset: 'Aura-win-ia32.exe' }
    return { mode: 'notify', reason: `no Windows build for ${arch}` }
  }
  if (platform === 'linux') {
    // The AppImage runtime sets APPIMAGE to the file it runs from. Without it
    // this is the .deb (apt owns the files) or the .zip: say so, never replace.
    if (arch === 'x64' && env.APPIMAGE) return { mode: 'install', kind: 'appimage', asset: 'Aura-linux-x86_64.AppImage' }
    return { mode: 'notify', reason: env.APPIMAGE ? `no AppImage for ${arch}` : 'installed from the .deb or the .zip' }
  }
  return { mode: 'notify', reason: `no build for ${platform}` }
}

// ---------------------------------------------------------------------------
// The signed manifest.
// ---------------------------------------------------------------------------

export interface ManifestAsset {
  name: string
  size: number
  /** Lowercase hex, 128 characters. */
  sha512: string
}

export interface UpdateManifest {
  schema: 1
  product: 'aura'
  version: string
  tag: string
  date: string
  assets: ManifestAsset[]
}

const SHA512_HEX = /^[0-9a-f]{128}$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** The 64-byte signature in a .sig file (base64, optional trailing newline), or null. */
export function signatureFromText(text: Buffer): Buffer | null {
  const s = text.toString('utf8').trim()
  if (s.length === 0 || s.length > 200 || !BASE64.test(s)) return null
  const bytes = Buffer.from(s, 'base64')
  return bytes.length === 64 ? bytes : null
}

/** A manifest's shape, strictly. Unknown fields are ignored so a later manifest can add some. */
export function parseManifest(json: unknown): Checked<UpdateManifest> {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, reason: 'manifest: not an object' }
  const m = json as Record<string, unknown>
  if (m.schema !== 1) return { ok: false, reason: 'manifest: unknown schema' }
  if (m.product !== 'aura') return { ok: false, reason: 'manifest: not aura' }
  if (!parseVersion(m.version)) return { ok: false, reason: 'manifest: bad version' }
  if (m.tag !== `v${m.version as string}`) return { ok: false, reason: 'manifest: tag and version differ' }
  if (typeof m.date !== 'string' || !Number.isFinite(Date.parse(m.date))) return { ok: false, reason: 'manifest: bad date' }
  if (!Array.isArray(m.assets) || m.assets.length === 0 || m.assets.length > 100) {
    return { ok: false, reason: 'manifest: bad asset list' }
  }
  const seen = new Set<string>()
  const assets: ManifestAsset[] = []
  for (const raw of m.assets) {
    const a = (raw ?? {}) as Record<string, unknown>
    if (!isAssetName(a.name)) return { ok: false, reason: 'manifest: bad asset name' }
    if (seen.has(a.name)) return { ok: false, reason: `manifest: ${a.name} twice` }
    seen.add(a.name)
    if (typeof a.size !== 'number' || !Number.isSafeInteger(a.size) || a.size <= 0 || a.size > MAX_UPDATE_BYTES) {
      return { ok: false, reason: `manifest: bad size for ${a.name}` }
    }
    if (typeof a.sha512 !== 'string' || !SHA512_HEX.test(a.sha512)) return { ok: false, reason: `manifest: bad sha512 for ${a.name}` }
    assets.push({ name: a.name, size: a.size, sha512: a.sha512 })
  }
  return {
    ok: true,
    value: { schema: 1, product: 'aura', version: m.version as string, tag: m.tag as string, date: m.date, assets },
  }
}

/**
 * The manifest in `manifestBytes`, only if `signatureText` is a valid Ed25519
 * signature of exactly those bytes by `publicKeyPem`. The signature is checked
 * before the bytes are even parsed.
 */
export function verifyManifest(manifestBytes: Buffer, signatureText: Buffer, publicKeyPem: string): Checked<UpdateManifest> {
  const key = updatePublicKey(publicKeyPem)
  if (!key) return { ok: false, reason: 'no update public key in this build' }
  if (manifestBytes.length === 0 || manifestBytes.length > MAX_MANIFEST_BYTES) return { ok: false, reason: 'manifest: bad length' }
  const signature = signatureFromText(signatureText)
  if (!signature) return { ok: false, reason: 'signature: not a 64-byte base64 signature' }
  let valid = false
  try {
    valid = crypto.verify(null, manifestBytes, key, signature)
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, reason: 'signature: does not match the manifest' }
  let json: unknown
  try {
    json = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    return { ok: false, reason: 'manifest: not JSON' }
  }
  return parseManifest(json)
}

export function manifestAsset(manifest: UpdateManifest, name: string): ManifestAsset | null {
  return manifest.assets.find((a) => a.name === name) ?? null
}

// ---------------------------------------------------------------------------
// A file on disk against its manifest entry: a regular file (not a link), of
// exactly the size, with exactly the sha512.
// ---------------------------------------------------------------------------

export async function fileProblem(filePath: string, expected: ManifestAsset): Promise<string | null> {
  let stat: fs.Stats
  try {
    stat = await fs.promises.lstat(filePath)
  } catch {
    return 'file: missing'
  }
  if (!stat.isFile()) return 'file: not a regular file'
  if (stat.size !== expected.size) return `file: ${stat.size} bytes, expected ${expected.size}`
  const hash = crypto.createHash('sha512')
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve())
  })
  return hash.digest('hex') === expected.sha512 ? null : 'file: sha512 does not match'
}

/** The same check without awaiting, for the moment aura quits (Electron's will-quit cannot wait). */
export function fileProblemSync(filePath: string, expected: ManifestAsset): string | null {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(filePath)
  } catch {
    return 'file: missing'
  }
  if (!stat.isFile()) return 'file: not a regular file'
  if (stat.size !== expected.size) return `file: ${stat.size} bytes, expected ${expected.size}`
  const hash = crypto.createHash('sha512')
  const fd = fs.openSync(filePath, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (n === 0) break
      hash.update(buffer.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex') === expected.sha512 ? null : 'file: sha512 does not match'
}
