// app/updateApply.ts
//
// Putting a verified update in place (app/updateCore.ts decides what is
// verified; app/updater.ts decides when). Each platform replaces the running
// copy where it is, and never half-way:
//
//   macOS     the release's zip for this Mac, unpacked into a private folder
//             and checked (its Info.plist names aura and the new version, its
//             executable is there, its code seal is intact), then swapped in
//             by a small detached shell script once aura has exited: the new
//             bundle is moved beside the old one, the old one is renamed
//             aside, the new one takes its name, and only then is the old one
//             deleted; any failure puts the old one back. Squirrel.Mac cannot
//             do this for ad-hoc signed builds (see updateCore.ts).
//   Windows   the release's NSIS installer, run silently (it is one-click and
//             per-user, so it replaces the installed aura in place, keeps the
//             settings and needs no admin), then aura is opened again.
//   Linux     the AppImage file this aura runs from (APPIMAGE) is replaced
//             by one rename in its own folder; the running copy keeps its
//             mounted image until it exits.
//
// The macOS script takes every path as an argument, quotes every use, runs
// with a fixed PATH, and refuses to touch anything but the running bundle and
// the verified bundle inside aura's own update folder.

import { execFile, type SpawnOptions } from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'

/** The only PATH the macOS helper runs with. */
export const HELPER_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

/** aura's bundle identifier (electron-builder.config.js appId). */
export const MAC_BUNDLE_ID = 'world.unreleased.presence'

// ---------------------------------------------------------------------------
// macOS: where the running bundle is, and whether it can be replaced.
// ---------------------------------------------------------------------------

/** /Applications/aura.app/Contents/MacOS/aura -> /Applications/aura.app; null for any other shape. */
export function macBundleFromExe(exePath: string): string | null {
  if (!path.isAbsolute(exePath) || path.normalize(exePath) !== exePath) return null
  const macos = path.dirname(exePath)
  const contents = path.dirname(macos)
  const bundle = path.dirname(contents)
  if (path.basename(macos) !== 'MacOS' || path.basename(contents) !== 'Contents') return null
  if (!bundle.endsWith('.app') || bundle === '/' || path.basename(bundle) === '.app') return null
  return bundle
}

/** Why the bundle cannot be replaced in place, or null when it can. */
export function macInstallProblem(bundle: string): string | null {
  // Gatekeeper runs a quarantined app from a read-only random path until it
  // is moved; replacing that copy would change nothing the next launch uses.
  if (bundle.includes('/AppTranslocation/')) return 'aura is running from a quarantined copy (move it to Applications)'
  try {
    const stat = fs.lstatSync(bundle)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return 'the app is not a plain folder'
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK)
    fs.accessSync(bundle, fs.constants.W_OK)
  } catch {
    // A disk image, a read-only volume, or a folder this account cannot write to.
    return `cannot write to ${path.dirname(bundle)}`
  }
  return null
}

export type RunResult = { code: number; stdout: string; stderr: string }
export type Run = (file: string, args: string[]) => Promise<RunResult>

/** execFile, never a shell; resolves with the exit code instead of throwing. */
export const runFile: Run = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 5 * 60_000, maxBuffer: 4 * 1024 * 1024, env: { PATH: HELPER_PATH } }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })

/**
 * Unpacks the (already verified) zip into `intoDir` with ditto, which keeps
 * the bundle's symlinks and permissions, and returns the one .app it holds.
 */
export async function extractMacZip(zipPath: string, intoDir: string, run: Run = runFile): Promise<string> {
  const result = await run('/usr/bin/ditto', ['-x', '-k', zipPath, intoDir])
  if (result.code !== 0) throw new Error(`ditto failed (${result.code}): ${result.stderr.trim().slice(0, 200)}`)
  const entries = fs.readdirSync(intoDir, { withFileTypes: true }).filter((e) => e.name !== '__MACOSX')
  if (entries.length !== 1) throw new Error(`the zip holds ${entries.length} entries, not one app`)
  const entry = entries[0]
  if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.endsWith('.app')) throw new Error('the zip does not hold an .app folder')
  return path.join(intoDir, entry.name)
}

function plistString(xml: string, key: string): string | null {
  const m = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(xml)
  return m ? m[1] : null
}

/** Why the unpacked bundle is not the aura `version` it should be, or null when it is. */
export async function macBundleProblem(appPath: string, version: string, run: Run = runFile): Promise<string | null> {
  try {
    const stat = fs.lstatSync(appPath)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return 'bundle: not a plain folder'
    const plistPath = path.join(appPath, 'Contents', 'Info.plist')
    let xml = fs.readFileSync(plistPath, 'utf8')
    if (xml.startsWith('bplist')) {
      const converted = await run('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', plistPath])
      if (converted.code !== 0) return 'bundle: unreadable Info.plist'
      xml = converted.stdout
    }
    const id = plistString(xml, 'CFBundleIdentifier')
    if (id !== MAC_BUNDLE_ID) return `bundle: identifier ${id}`
    const shortVersion = plistString(xml, 'CFBundleShortVersionString')
    if (shortVersion !== version) return `bundle: version ${shortVersion}, expected ${version}`
    const executable = plistString(xml, 'CFBundleExecutable')
    if (!executable || !/^[A-Za-z0-9 ._-]+$/.test(executable) || executable.startsWith('.')) return 'bundle: bad CFBundleExecutable'
    const exe = fs.lstatSync(path.join(appPath, 'Contents', 'MacOS', executable))
    if (!exe.isFile() || (exe.mode & 0o111) === 0) return 'bundle: the executable is missing'
    const seal = await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath])
    if (seal.code !== 0) return `bundle: code seal broken: ${seal.stderr.trim().slice(0, 200)}`
    return null
  } catch (error) {
    return `bundle: ${(error as Error).message}`
  }
}

// ---------------------------------------------------------------------------
// macOS: the swap, done by a detached script after aura has exited.
//
// Arguments: <pid> <app> <new app> <updates folder> <relaunch 0|1>. Exit 0
// means the new version is in place; any other exit left the old one there.
// Its output goes to aura-update.log in userData.
// ---------------------------------------------------------------------------

export const MAC_SWAP_SCRIPT = `#!/bin/sh
# aura's macOS update helper (app/updateApply.ts writes it; never edit by hand).
# Run as: /bin/sh <this> <pid> <app> <new app> <updates folder> <relaunch 0|1>
set -u

WAITED=0
log() { printf '%s %s\\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"; }
# Once aura has exited for a restart, a failure still reopens it: the old version.
fail() {
  log "update not applied: $*"
  if [ "$WAITED" = 1 ] && [ "$RELAUNCH" = 1 ] && [ -d "$APP" ]; then
    open "$APP" || log "could not reopen $APP"
  fi
  exit 1
}

RELAUNCH=0
APP=
[ "$#" -eq 5 ] || fail "expected 5 arguments, got $#"
PID="$1"
APP="$2"
NEW="$3"
UPDATES="$4"
RELAUNCH="$5"

case "$PID" in ''|*[!0-9]*) fail "bad pid" ;; esac
case "$RELAUNCH" in 0|1) ;; *) fail "bad relaunch flag" ;; esac

plain_path() {
  case "$1" in /*) ;; *) return 1 ;; esac
  case "$1" in *//*|*/./*|*/../*|*/.|*/..) return 1 ;; esac
  return 0
}
is_bundle() {
  plain_path "$1" || return 1
  case "$1" in *.app) ;; *) return 1 ;; esac
  [ -d "$1" ] && [ ! -L "$1" ] && [ -f "$1/Contents/Info.plist" ]
}

plain_path "$UPDATES" || fail "bad updates folder"
[ -d "$UPDATES" ] && [ ! -L "$UPDATES" ] || fail "no updates folder"
case "$NEW" in "$UPDATES"/*) ;; *) fail "the new version is not in the updates folder" ;; esac
[ "$APP" != "$NEW" ] || fail "same path twice"
is_bundle "$APP" || fail "not an app bundle: $APP"
is_bundle "$NEW" || fail "not an app bundle: $NEW"

DIR=$(dirname "$APP")
STAGE="$DIR/.aura-update-new.app"
BACKUP="$DIR/.aura-update-old.app"

# One helper at a time.
LOCK="$UPDATES/swap.lock"
mkdir "$LOCK" 2>/dev/null || fail "another update is running"
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

# Wait for aura to exit (60 s at most: it is quitting as this starts).
i=0
while kill -0 "$PID" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -le 600 ] || fail "aura did not exit"
  sleep 0.1
done
WAITED=1

# Checked again: aura has exited, nothing may have moved since.
is_bundle "$APP" || fail "the app moved: $APP"
is_bundle "$NEW" || fail "the new version moved: $NEW"

# Leftovers of an earlier attempt (fixed names, beside the app, ours).
if [ -e "$STAGE" ] || [ -L "$STAGE" ]; then rm -rf "$STAGE" || fail "cannot clear $STAGE"; fi
if [ -e "$BACKUP" ] || [ -L "$BACKUP" ]; then rm -rf "$BACKUP" || fail "cannot clear $BACKUP"; fi

# 1. The new version beside the old one (a copy, if they are on different disks).
if ! mv "$NEW" "$STAGE"; then
  rm -rf "$STAGE"
  fail "cannot move the new version next to $APP"
fi
# Never quarantined by aura's own download; cleared on the new copy only, in case.
xattr -dr com.apple.quarantine "$STAGE" 2>/dev/null || true

# 2. The swap: two renames in one folder.
if ! mv "$APP" "$BACKUP"; then
  rm -rf "$STAGE"
  fail "cannot move the old version aside"
fi
if ! mv "$STAGE" "$APP"; then
  log "cannot move the new version in; putting the old one back"
  if mv "$BACKUP" "$APP"; then
    rm -rf "$STAGE"
    fail "rolled back to the old version"
  fi
  fail "ROLLBACK FAILED: the old version is at $BACKUP"
fi

# 3. Done: the old version goes.
rm -rf "$BACKUP" || log "could not remove $BACKUP"
log "updated $APP"
if [ "$RELAUNCH" = 1 ]; then
  open "$APP" || log "could not reopen $APP"
fi
exit 0
`

/** Writes the helper into `dir` (a private folder of aura's), 0700, and returns its path. */
export function writeMacSwapScript(dir: string): string {
  const scriptPath = path.join(dir, `swap-${crypto.randomBytes(6).toString('hex')}.sh`)
  fs.writeFileSync(scriptPath, MAC_SWAP_SCRIPT, { mode: 0o700, flag: 'wx' })
  return scriptPath
}

export interface MacSwap {
  scriptPath: string
  pid: number
  app: string
  newApp: string
  updatesDir: string
  relaunch: boolean
}

/** The command line, exactly: `/bin/sh` and these arguments, no shell parsing anywhere. */
export function macSwapCommand(swap: MacSwap): { file: string; args: string[] } {
  if (!Number.isSafeInteger(swap.pid) || swap.pid <= 0) throw new Error('bad pid')
  for (const p of [swap.scriptPath, swap.app, swap.newApp, swap.updatesDir]) {
    if (!path.isAbsolute(p) || path.normalize(p) !== p) throw new Error(`not a plain absolute path: ${p}`)
  }
  if (!swap.app.endsWith('.app') || !swap.newApp.endsWith('.app')) throw new Error('not an .app path')
  if (!swap.newApp.startsWith(swap.updatesDir + path.sep)) throw new Error('the new app is not in the updates folder')
  if (!swap.scriptPath.startsWith(swap.updatesDir + path.sep)) throw new Error('the script is not in the updates folder')
  return {
    file: '/bin/sh',
    args: [swap.scriptPath, String(swap.pid), swap.app, swap.newApp, swap.updatesDir, swap.relaunch ? '1' : '0'],
  }
}

/** spawn options for the detached helper: its own session, a fixed PATH, output to `logFd`. */
export function helperSpawnOptions(logFd: number | 'ignore'): SpawnOptions {
  return { detached: true, stdio: ['ignore', logFd, logFd], env: { PATH: HELPER_PATH } }
}

// ---------------------------------------------------------------------------
// Windows: electron-builder's one-click NSIS installer, silently.
//   --updated    it is an update: wait for aura to exit (then close it), keep
//                the shortcuts the person removed removed, keep the settings
//   /S           no window
//   --force-run  open aura when done (left off when aura was just quitting)
// The same arguments electron-updater uses for these installers.
// ---------------------------------------------------------------------------

export function windowsInstallerArgs(relaunch: boolean): string[] {
  return relaunch ? ['--updated', '/S', '--force-run'] : ['--updated', '/S']
}

// ---------------------------------------------------------------------------
// Linux: the AppImage file itself.
// ---------------------------------------------------------------------------

/** The AppImage this aura runs from, when it is one this account can replace; null otherwise. */
export function appImageTarget(appImageEnv: string | undefined): string | null {
  if (!appImageEnv || !path.isAbsolute(appImageEnv) || path.normalize(appImageEnv) !== appImageEnv) return null
  if (!/\.appimage$/i.test(appImageEnv)) return null
  try {
    const stat = fs.lstatSync(appImageEnv)
    if (!stat.isFile()) return null
    fs.accessSync(path.dirname(appImageEnv), fs.constants.W_OK)
  } catch {
    return null
  }
  return appImageEnv
}

/**
 * Copies the verified AppImage next to `target` under a new private name,
 * makes it executable, and renames it over `target`: one atomic step, so the
 * file at `target` is always either the old version or the whole new one.
 */
export function replaceAppImageSync(target: string, verifiedFile: string): void {
  const temp = path.join(path.dirname(target), `.aura-update-${crypto.randomBytes(6).toString('hex')}.AppImage`)
  try {
    fs.copyFileSync(verifiedFile, temp, fs.constants.COPYFILE_EXCL)
    fs.chmodSync(temp, 0o755)
    const fd = fs.openSync(temp, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, target)
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      /* nothing to remove */
    }
    throw error
  }
}
