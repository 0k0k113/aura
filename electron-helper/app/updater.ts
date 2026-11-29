// app/updater.ts
//
// When aura looks for, fetches and installs an update (1.0.16). What is
// trusted lives in app/updateCore.ts, the network in app/updateFetch.ts, the
// replacing in app/updateApply.ts; this file only orders them.
//
//   * It looks once shortly after launch (45 s to 3 min, at random, so a
//     thousand copies opened by one announcement do not ask GitHub at once)
//     and then every four hours or so. GitHub allows 60 unauthenticated API
//     calls an hour per address: every check sends the last answer's ETag, and
//     "nothing changed" (304) does not count. A 403 or 429 waits for the time
//     GitHub names (15 minutes to a day); other failures wait 30 minutes,
//     doubling to six hours.
//   * A newer version is fetched quietly, checked (signed manifest, size,
//     sha512, and on a Mac the unpacked bundle), and only then is the person
//     told, once per version per launch: "Update ready: restart to update". The
//     tray keeps a "Restart to update to vX" item until then. Quitting instead
//     applies it as aura closes, without reopening.
//   * A copy that cannot replace itself (a .deb or .zip on Linux, a Mac app
//     run from the disk image or a folder it cannot write to) is told once per
//     version per launch, with a button that opens the release page.
//   * Any failure means no update and one "[Update]" log line; nothing is
//     half-applied, and the next check starts over.
//
// The page in the window can only ask for the state, ask for a check (at most
// one every ten minutes), and ask for the restart (main.ts, 'update:*').

import * as fs from 'fs'
import * as path from 'path'
import type { SpawnOptions } from 'child_process'
import {
  LATEST_RELEASE_API,
  MANIFEST_ASSET,
  MAX_MANIFEST_BYTES,
  MAX_RELEASE_JSON_BYTES,
  MAX_SIGNATURE_BYTES,
  RELEASES_PAGE,
  SIGNATURE_ASSET,
  fileProblem,
  fileProblemSync,
  isStrictlyNewer,
  manifestAsset,
  parseLatestRelease,
  parseVersion,
  planFor,
  releaseAssetUrl,
  updatePublicKey,
  verifyManifest,
  type LatestRelease,
  type ManifestAsset,
  type UpdateManifest,
  type UpdatePlan,
} from './updateCore'
import { downloadVerified, fetchSmall, type Transport } from './updateFetch'
import {
  appImageTarget,
  extractMacZip,
  helperSpawnOptions,
  macBundleFromExe,
  macBundleProblem,
  macInstallProblem,
  macSwapCommand,
  replaceAppImageSync,
  windowsInstallerArgs,
  writeMacSwapScript,
  type Run,
} from './updateApply'

export const FIRST_CHECK_MIN_MS = 45_000
export const FIRST_CHECK_MAX_MS = 180_000
export const CHECK_EVERY_MS = 4 * 60 * 60_000
export const CHECK_JITTER_MS = 30 * 60_000
/** The page's "check now" is a no-op within this long of the last check. */
export const MANUAL_CHECK_GAP_MS = 10 * 60_000
export const RETRY_FIRST_MS = 30 * 60_000
export const RETRY_MAX_MS = 6 * 60 * 60_000
export const RATE_LIMIT_MIN_MS = 15 * 60_000
export const RATE_LIMIT_MAX_MS = 24 * 60 * 60_000
/** Restart pressed but aura still running this long after (a page held the quit): back to "ready". */
export const APPLY_GRACE_MS = 75_000

export const UPDATES_DIR_NAME = 'aura-updates'
export const STATE_FILE_NAME = 'aura-update-state.json'
export const HELPER_LOG_NAME = 'aura-update.log'

export type UpdateStatus = 'disabled' | 'idle' | 'checking' | 'downloading' | 'ready' | 'available' | 'applying' | 'error'

/** All the page ever learns: no paths, no URLs, no error text. */
export interface UpdateState {
  status: UpdateStatus
  /** The running version. */
  current: string
  /** The newer version, while there is one (available, downloading, ready, applying); else null. */
  version: string | null
}

export interface UpdaterSystem {
  spawn(file: string, args: string[], options: SpawnOptions): { unref(): void }
  quit(): void
  relaunch(options: { execPath: string; args: string[] }): void
  openExternal(url: string): void
  run: Run
}

export interface UpdaterUi {
  /** "Update ready: restart to update." True means restart now. Asked once per version per launch. */
  askToRestart(version: string): Promise<boolean>
  /** A newer version this copy cannot install. True means open the release page. Once per version per launch. */
  askToDownload(version: string, reason: string): Promise<boolean>
}

export interface UpdaterOptions {
  currentVersion: string
  platform: string
  arch: string
  env: { APPIMAGE?: string; PORTABLE_EXECUTABLE_FILE?: string; AURA_DISABLE_UPDATES?: string }
  isPackaged: boolean
  pid: number
  /** app.getPath('exe'): the running bundle on a Mac is found from it, never from anything else. */
  exePath: string
  userDataDir: string
  publicKeyPem: string
  system: UpdaterSystem
  ui: UpdaterUi
  transport?: Transport
  log?: (line: string) => void
  now?: () => number
  random?: () => number
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
}

export type TrayUpdateItem = { label: string; action: 'restart' | 'download' | null }

type Staged =
  | { kind: 'mac-zip'; version: string; dir: string; app: string }
  | { kind: 'windows-installer'; version: string; dir: string; file: string; asset: ManifestAsset }
  | { kind: 'appimage'; version: string; dir: string; file: string; asset: ManifestAsset; target: string }

/**
 * `attempted`: the version an update was last started for, to tell the next
 * launch whether it went in. `failed`: a version that did not, offered as a
 * download from then on instead of failing again (a newer one is tried).
 */
type Saved = { etag: string | null; release: LatestRelease | null; attempted: string | null; failed: string | null }

class RateLimited extends Error {
  constructor(readonly untilMs: number) {
    super('GitHub rate limit')
  }
}

const SAFE_ETAG = /^(W\/)?"[\x21\x23-\x7e]{1,200}"$/

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

export class Updater {
  private readonly o: UpdaterOptions
  private readonly now: () => number
  private readonly random: () => number
  private readonly timers: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
  private readonly log: (line: string) => void
  private readonly plan: UpdatePlan
  private readonly updatesDir: string
  private readonly disabledReason: string | null

  private status: UpdateStatus = 'idle'
  private version: string | null = null
  private staged: Staged | null = null
  private notifyReason = ''
  private saved: Saved = { etag: null, release: null, attempted: null, failed: null }
  /** A version whose install did not go in on this machine: told about, not tried again. */
  private applyFailedFor: string | null = null
  private timer: unknown = null
  private applyTimer: unknown = null
  private inFlight: Promise<void> | null = null
  private lastCheckStartedAt = -Infinity
  private rateLimitedUntil = 0
  private failures = 0
  private lastError: string | null = null
  private readonly recent: string[] = []
  private readonly asked = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private started = false

  constructor(options: UpdaterOptions) {
    this.o = options
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.timers = options.timers ?? {
      set: (fn, ms) => {
        const handle = setTimeout(fn, ms)
        // A pending check must never keep aura alive on its own.
        ;(handle as { unref?: () => void }).unref?.()
        return handle
      },
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
    const sink = options.log ?? ((line: string) => console.log(line))
    this.log = (line) => {
      const stamped = `[Update] ${line}`
      this.recent.push(`${new Date(this.now()).toISOString()} ${line}`)
      if (this.recent.length > 30) this.recent.shift()
      sink(stamped)
    }
    this.plan = planFor(options.platform, options.arch, options.env)
    this.updatesDir = path.join(options.userDataDir, UPDATES_DIR_NAME)

    if (!options.isPackaged) this.disabledReason = 'a development build'
    else if (options.env.AURA_DISABLE_UPDATES === '1') this.disabledReason = 'AURA_DISABLE_UPDATES=1'
    else if (!parseVersion(options.currentVersion)) this.disabledReason = `the running version "${options.currentVersion}" is not X.Y.Z`
    else if (!updatePublicKey(options.publicKeyPem)) this.disabledReason = 'no update public key in this build'
    else this.disabledReason = null
    if (this.disabledReason) this.status = 'disabled'
  }

  // ----- what the rest of the app sees ------------------------------------

  getState(): UpdateState {
    return { status: this.status, current: this.o.currentVersion, version: this.version }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  trayItem(): TrayUpdateItem | null {
    const v = this.version
    switch (this.status) {
      case 'ready':
        return { label: `Restart to update to v${v}`, action: 'restart' }
      case 'available':
        return { label: `Download aura v${v}`, action: 'download' }
      case 'downloading':
        return { label: `Downloading update v${v}…`, action: null }
      case 'applying':
        return { label: `Updating to v${v}…`, action: null }
      default:
        return null
    }
  }

  trayAction(action: 'restart' | 'download'): void {
    if (action === 'restart') this.restartToUpdate()
    else if (action === 'download' && this.status === 'available') this.o.system.openExternal(RELEASES_PAGE)
  }

  diagnostics(): Record<string, unknown> {
    return {
      ...this.getState(),
      disabledReason: this.disabledReason,
      plan: this.plan.mode === 'install' ? this.plan.asset : `notify (${this.plan.reason})`,
      lastError: this.lastError,
      lastCheckAt: Number.isFinite(this.lastCheckStartedAt) ? new Date(this.lastCheckStartedAt).toISOString() : null,
      recent: [...this.recent],
    }
  }

  // ----- lifecycle --------------------------------------------------------

  start(): void {
    if (this.started) return
    this.started = true
    if (this.disabledReason) {
      this.log(`off: ${this.disabledReason}`)
      return
    }
    this.saved = this.readSaved()
    this.reportLastHelperRun()
    let failed = this.saved.failed
    if (this.saved.attempted && isStrictlyNewer(this.saved.attempted, this.o.currentVersion)) {
      // Still older than what was being installed: it did not go in (the helper's
      // line above says why). That version is offered as a download from now
      // on, never tried again; a newer one is.
      failed = this.saved.attempted
      this.log(`the update to ${failed} did not go in; it will be offered as a download instead`)
    }
    if (failed && !isStrictlyNewer(failed, this.o.currentVersion)) failed = null
    this.applyFailedFor = failed
    if (this.saved.attempted !== null || this.saved.failed !== failed) {
      this.saved = { ...this.saved, attempted: null, failed }
      this.writeSaved()
    }
    // Leftovers of an earlier launch (an applied update's installer, a failed download).
    this.timers.set(() => this.cleanUpdatesDir(), 30_000)
    const first = FIRST_CHECK_MIN_MS + Math.floor(this.random() * (FIRST_CHECK_MAX_MS - FIRST_CHECK_MIN_MS))
    this.schedule(first)
  }

  /** The page's "check now", and the tray's. A no-op within ten minutes of the last check. */
  async checkNow(): Promise<UpdateState> {
    if (this.disabledReason) return this.getState()
    if (this.inFlight) {
      await this.inFlight
      return this.getState()
    }
    const now = this.now()
    if (now - this.lastCheckStartedAt < MANUAL_CHECK_GAP_MS || now < this.rateLimitedUntil) return this.getState()
    await this.check()
    return this.getState()
  }

  /** Applies the ready update and restarts into it. False when there is none, or it could not start. */
  restartToUpdate(): boolean {
    if (this.status !== 'ready' || !this.staged) return false
    const staged = this.staged
    this.setStatus('applying')
    try {
      this.apply(staged, true)
    } catch (error) {
      this.forgetAttempt()
      this.fail(`could not apply ${staged.version}: ${(error as Error).message}`)
      this.discardStaged()
      return false
    }
    this.log(`restarting into ${staged.version}`)
    this.applyTimer = this.timers.set(() => {
      // Still running: a page held the quit, and the helper gave up waiting.
      if (this.status === 'applying') {
        this.log('aura did not quit; the update is still ready')
        this.setStatus('ready')
      }
    }, APPLY_GRACE_MS)
    this.o.system.quit()
    return true
  }

  /** From will-quit: a ready update is applied as aura closes, without reopening. Synchronous. */
  applyOnQuit(): void {
    if (this.status !== 'ready' || !this.staged) return
    const staged = this.staged
    this.setStatus('applying')
    try {
      this.apply(staged, false)
      this.log(`applying ${staged.version} as aura quits`)
    } catch (error) {
      this.forgetAttempt()
      this.fail(`could not apply ${staged.version} on quit: ${(error as Error).message}`)
    }
  }

  stop(): void {
    if (this.timer) this.timers.clear(this.timer)
    if (this.applyTimer) this.timers.clear(this.applyTimer)
    this.timer = null
    this.applyTimer = null
  }

  // ----- internals ----------------------------------------------------------

  private setStatus(status: UpdateStatus, version: string | null = this.version): void {
    if (status === this.status && version === this.version) return
    this.status = status
    this.version = version
    for (const listener of Array.from(this.listeners)) {
      try {
        listener()
      } catch {
        // a listener's failure is its own
      }
    }
  }

  private fail(message: string): void {
    this.lastError = message
    this.log(message)
    this.setStatus('error', null)
  }

  private schedule(ms: number): void {
    if (this.timer) this.timers.clear(this.timer)
    this.timer = this.timers.set(() => {
      this.timer = null
      void this.check()
    }, Math.max(1_000, Math.round(ms)))
  }

  private normalDelay(): number {
    return CHECK_EVERY_MS + (this.random() * 2 - 1) * CHECK_JITTER_MS
  }

  private check(): Promise<void> {
    if (this.inFlight) return this.inFlight
    this.inFlight = this.runCheck().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async runCheck(): Promise<void> {
    // One update at a time: nothing to look for while one is on its way or waiting.
    if (this.status === 'downloading' || this.status === 'ready' || this.status === 'applying' || this.status === 'disabled') {
      this.schedule(this.normalDelay())
      return
    }
    this.lastCheckStartedAt = this.now()
    const before = this.status
    this.setStatus('checking', before === 'available' ? this.version : null)
    let next = this.normalDelay()
    try {
      const release = await this.readLatestRelease()
      if (!release || !isStrictlyNewer(release.version, this.o.currentVersion)) {
        if (release) this.log(`up to date (${this.o.currentVersion}; latest ${release.version})`)
        this.setStatus('idle', null)
      } else {
        const installProblem =
          release.version === this.applyFailedFor ? 'it did not install itself last time' : this.installProblem()
        if (installProblem) {
          this.notifyOnly(release.version, installProblem)
        } else {
          await this.fetchUpdate(release)
        }
      }
      this.failures = 0
    } catch (error) {
      if (error instanceof RateLimited) {
        this.rateLimitedUntil = error.untilMs
        next = Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, error.untilMs - this.now()))
        this.log(`GitHub says wait; next check in ${Math.round(next / 60_000)} min`)
        this.setStatus('idle', null)
      } else {
        this.failures += 1
        next = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (this.failures - 1)) * (0.8 + this.random() * 0.4)
        this.fail(`no update: ${(error as Error).message}`)
      }
    } finally {
      this.schedule(next)
    }
  }

  /** Why this copy cannot replace itself, or null when it can. */
  private installProblem(): string | null {
    if (this.plan.mode === 'notify') return this.plan.reason
    if (this.plan.kind === 'mac-zip') {
      const bundle = macBundleFromExe(this.o.exePath)
      if (!bundle) return 'aura is not running from an app bundle'
      return macInstallProblem(bundle)
    }
    if (this.plan.kind === 'appimage') {
      return appImageTarget(this.o.env.APPIMAGE) ? null : 'cannot replace the AppImage file'
    }
    return null
  }

  private notifyOnly(version: string, reason: string): void {
    this.notifyReason = reason
    this.log(`${version} is out; this copy cannot update itself (${reason})`)
    this.setStatus('available', version)
    if (this.asked.has(`download:${version}`)) return
    this.asked.add(`download:${version}`)
    void this.o.ui
      .askToDownload(version, this.notifyReason)
      .then((open) => {
        if (open && this.status === 'available') this.o.system.openExternal(RELEASES_PAGE)
      })
      .catch(() => {})
  }

  private apiHeaders(): Record<string, string> {
    return { 'User-Agent': `aura-updater/${this.o.currentVersion}` }
  }

  private async readLatestRelease(): Promise<LatestRelease | null> {
    const headers: Record<string, string> = {
      ...this.apiHeaders(),
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (this.saved.etag && this.saved.release) headers['If-None-Match'] = this.saved.etag
    const answer = await fetchSmall(LATEST_RELEASE_API, {
      headers,
      maxBytes: MAX_RELEASE_JSON_BYTES,
      transport: this.o.transport,
      timeoutMs: 60_000,
    })
    if (answer.status === 304 && this.saved.release) return this.saved.release
    if (answer.status === 403 || answer.status === 429) throw new RateLimited(this.rateLimitEnd(answer.headers))
    if (answer.status === 404) return null
    if (answer.status !== 200) throw new Error(`the release API answered ${answer.status}`)
    let body: unknown
    try {
      body = JSON.parse(answer.body.toString('utf8'))
    } catch {
      throw new Error('the release API answered something that is not JSON')
    }
    const parsed = parseLatestRelease(body)
    if (!parsed.ok) throw new Error(parsed.reason)
    const etag = headerValue(answer.headers, 'etag')
    this.saved = { ...this.saved, etag: etag && SAFE_ETAG.test(etag) ? etag : null, release: parsed.value }
    this.writeSaved()
    return parsed.value
  }

  private rateLimitEnd(headers: Record<string, string | string[] | undefined>): number {
    const now = this.now()
    const retryAfter = Number(headerValue(headers, 'retry-after'))
    if (Number.isFinite(retryAfter) && retryAfter > 0) return now + retryAfter * 1000
    const reset = Number(headerValue(headers, 'x-ratelimit-reset'))
    if (headerValue(headers, 'x-ratelimit-remaining') === '0' && Number.isFinite(reset) && reset * 1000 > now) return reset * 1000
    return now + 60 * 60_000
  }

  private async readManifest(release: LatestRelease): Promise<UpdateManifest> {
    if (!release.assets.includes(MANIFEST_ASSET) || !release.assets.includes(SIGNATURE_ASSET)) {
      throw new Error(`${release.tag} has no signed manifest (yet)`)
    }
    const get = async (name: string, maxBytes: number): Promise<Buffer> => {
      const answer = await fetchSmall(releaseAssetUrl(release.tag, name), {
        headers: { ...this.apiHeaders(), Accept: 'application/octet-stream' },
        maxBytes,
        transport: this.o.transport,
        timeoutMs: 60_000,
      })
      if (answer.status !== 200) throw new Error(`${name} answered ${answer.status}`)
      return answer.body
    }
    const manifestBytes = await get(MANIFEST_ASSET, MAX_MANIFEST_BYTES)
    const signature = await get(SIGNATURE_ASSET, MAX_SIGNATURE_BYTES)
    const verified = verifyManifest(manifestBytes, signature, this.o.publicKeyPem)
    if (!verified.ok) throw new Error(verified.reason)
    const manifest = verified.value
    if (manifest.tag !== release.tag || manifest.version !== release.version) {
      throw new Error(`the manifest is for ${manifest.tag}, not ${release.tag}`)
    }
    if (!isStrictlyNewer(manifest.version, this.o.currentVersion)) throw new Error(`refusing ${manifest.version}: not newer`)
    return manifest
  }

  private async fetchUpdate(release: LatestRelease): Promise<void> {
    if (this.plan.mode !== 'install') return
    const plan = this.plan
    if (!release.assets.includes(plan.asset)) throw new Error(`${release.tag} has no ${plan.asset}`)
    const manifest = await this.readManifest(release)
    const asset = manifestAsset(manifest, plan.asset)
    if (!asset) throw new Error(`the manifest does not list ${plan.asset}`)

    this.log(`${manifest.version} is out; downloading ${asset.name} (${asset.size} bytes)`)
    this.setStatus('downloading', manifest.version)
    this.ensureUpdatesDir()
    const dir = fs.mkdtempSync(path.join(this.updatesDir, `${manifest.version}-`))
    try {
      const file = path.join(dir, asset.name)
      await downloadVerified(releaseAssetUrl(release.tag, asset.name), file, asset, {
        headers: this.apiHeaders(),
        transport: this.o.transport,
        timeoutMs: 30 * 60_000,
        idleTimeoutMs: 60_000,
      })
      // Read back from disk: what is used is what was checked.
      const problem = await fileProblem(file, asset)
      if (problem) throw new Error(problem)

      let staged: Staged
      if (plan.kind === 'mac-zip') {
        const into = path.join(dir, 'app')
        fs.mkdirSync(into, { mode: 0o700 })
        const app = await extractMacZip(file, into, this.o.system.run)
        const bundleProblem = await macBundleProblem(app, manifest.version, this.o.system.run)
        if (bundleProblem) throw new Error(bundleProblem)
        fs.rmSync(file, { force: true })
        staged = { kind: 'mac-zip', version: manifest.version, dir, app }
      } else if (plan.kind === 'windows-installer') {
        staged = { kind: 'windows-installer', version: manifest.version, dir, file, asset }
      } else {
        const target = appImageTarget(this.o.env.APPIMAGE)
        if (!target) throw new Error('cannot replace the AppImage file')
        staged = { kind: 'appimage', version: manifest.version, dir, file, asset, target }
      }
      this.staged = staged
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true })
      throw error
    }

    this.log(`${manifest.version} is downloaded and verified; ready to restart`)
    this.lastError = null
    this.setStatus('ready', manifest.version)
    this.askToRestartOnce(manifest.version)
  }

  private askToRestartOnce(version: string): void {
    if (this.asked.has(`restart:${version}`)) return
    this.asked.add(`restart:${version}`)
    void this.o.ui
      .askToRestart(version)
      .then((restart) => {
        if (restart) this.restartToUpdate()
      })
      .catch(() => {})
  }

  private apply(staged: Staged, relaunch: boolean): void {
    // Written first, so the next launch can tell whether it went in.
    this.saved = { ...this.saved, attempted: staged.version }
    this.writeSaved()
    if (staged.kind === 'mac-zip') {
      const bundle = macBundleFromExe(this.o.exePath)
      if (!bundle) throw new Error('aura is not running from an app bundle')
      const problem = macInstallProblem(bundle)
      if (problem) throw new Error(problem)
      if (!fs.existsSync(path.join(staged.app, 'Contents', 'Info.plist'))) throw new Error('the downloaded app is gone')
      const command = macSwapCommand({
        scriptPath: writeMacSwapScript(staged.dir),
        pid: this.o.pid,
        app: bundle,
        newApp: staged.app,
        updatesDir: this.updatesDir,
        relaunch,
      })
      const logFd = this.openHelperLog()
      try {
        this.o.system.spawn(command.file, command.args, helperSpawnOptions(logFd ?? 'ignore')).unref()
      } finally {
        if (logFd !== null) fs.closeSync(logFd)
      }
      return
    }
    // Checked once more right before it runs or replaces anything.
    const problem = fileProblemSync(staged.file, staged.asset)
    if (problem) throw new Error(problem)
    if (staged.kind === 'windows-installer') {
      this.o.system.spawn(staged.file, windowsInstallerArgs(relaunch), { detached: true, stdio: 'ignore' }).unref()
      return
    }
    replaceAppImageSync(staged.target, staged.file)
    fs.rmSync(staged.file, { force: true })
    if (relaunch) this.o.system.relaunch({ execPath: staged.target, args: [] })
  }

  /** Nothing was started after all: the next launch has nothing to judge. */
  private forgetAttempt(): void {
    this.saved = { ...this.saved, attempted: null }
    this.writeSaved()
  }

  private discardStaged(): void {
    const staged = this.staged
    this.staged = null
    if (staged) fs.rmSync(staged.dir, { recursive: true, force: true })
  }

  // ----- files in userData ----------------------------------------------------

  private ensureUpdatesDir(): void {
    fs.mkdirSync(this.updatesDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(this.updatesDir, 0o700)
    const stat = fs.lstatSync(this.updatesDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('the updates folder is not a folder')
  }

  /** Everything in aura-updates is this updater's own; a later launch clears it. */
  private cleanUpdatesDir(): void {
    if (this.status === 'downloading' || this.status === 'ready' || this.status === 'applying') return
    let names: string[]
    try {
      const stat = fs.lstatSync(this.updatesDir)
      if (!stat.isDirectory() || stat.isSymbolicLink()) return
      names = fs.readdirSync(this.updatesDir)
    } catch {
      return
    }
    for (const name of names) {
      const full = path.join(this.updatesDir, name)
      if (path.dirname(full) !== this.updatesDir) continue
      try {
        fs.rmSync(full, { recursive: true, force: true })
      } catch {
        // A Windows installer still finishing; the next launch gets it.
      }
    }
  }

  private readSaved(): Saved {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.o.userDataDir, STATE_FILE_NAME), 'utf8')) as {
        etag?: unknown
        release?: unknown
        attempted?: unknown
        failed?: unknown
      }
      const etag = typeof raw.etag === 'string' && SAFE_ETAG.test(raw.etag) ? raw.etag : null
      const attempted = typeof raw.attempted === 'string' && parseVersion(raw.attempted) ? raw.attempted : null
      const failed = typeof raw.failed === 'string' && parseVersion(raw.failed) ? raw.failed : null
      const release = raw.release as { tag?: unknown; assets?: unknown } | null
      if (!release || typeof release !== 'object') return { etag: null, release: null, attempted, failed }
      const parsed = parseLatestRelease({ tag_name: release.tag, assets: Array.isArray(release.assets) ? release.assets.map((name) => ({ name })) : [] })
      return parsed.ok ? { etag, release: parsed.value, attempted, failed } : { etag: null, release: null, attempted, failed }
    } catch {
      return { etag: null, release: null, attempted: null, failed: null }
    }
  }

  private writeSaved(): void {
    try {
      const file = path.join(this.o.userDataDir, STATE_FILE_NAME)
      const temp = `${file}.${process.pid}.tmp`
      const body = JSON.stringify({
        etag: this.saved.etag,
        release: this.saved.release && { tag: this.saved.release.tag, assets: this.saved.release.assets },
        attempted: this.saved.attempted,
        failed: this.saved.failed,
      })
      fs.writeFileSync(temp, body, { mode: 0o600 })
      fs.renameSync(temp, file)
    } catch {
      // Only the ETag is lost: the next check is a full one.
    }
  }

  private openHelperLog(): number | null {
    try {
      const file = path.join(this.o.userDataDir, HELPER_LOG_NAME)
      try {
        if (fs.statSync(file).size > 256 * 1024) fs.truncateSync(file, 0)
      } catch {
        // no log yet
      }
      return fs.openSync(file, 'a', 0o600)
    } catch {
      return null
    }
  }

  /** The macOS helper's last word, from the previous launch, into the log and diagnostics. */
  private reportLastHelperRun(): void {
    try {
      const text = fs.readFileSync(path.join(this.o.userDataDir, HELPER_LOG_NAME), 'utf8')
      const last = text.trim().split('\n').pop()
      if (last) this.log(`last update helper run: ${last.slice(0, 300)}`)
    } catch {
      // never ran
    }
  }
}
