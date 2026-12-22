Discord Rich Presence for **unreleased.world**. Install it, leave it running,
and whatever you play on the site shows up on your Discord profile — cover art,
track, artist, elapsed time. Nothing shows while you're paused.

## What's new in 1.0.18

**The round icon is back on Windows.** The desktop shortcut, taskbar and Start
menu show aura as the round black disc with the pink ring again, with nothing
behind it, instead of a black square. Thanks to ninja.zyrex for asking. The Mac
icon stays as it is.

## In 1.0.17

**Play, pause and skip from the taskbar (Windows).** Hover over aura in the
taskbar and the little preview window now has previous, play/pause and skip
buttons under it, like Spotify's. Go back a song, pause, or skip without
opening the window. They show up once something is in the player, the middle
one flips between play and pause with the music, and previous and skip go
grey when they can't do anything (a 30-second preview, a shared link, or
listening along when the host has skipping off). Previous works like the
one in the app: past a few seconds in it starts the song over.

You get this one on its own: aura updates itself since 1.0.16.

## In 1.0.16

**aura updates itself.** From this version on, aura looks for a new version
a minute or two after you open it and every few hours while it runs. When
there is one, it downloads it in the background, checks it's the real thing
(signed by unreleased.world's release process, every file's size and
fingerprint matching), and asks you once: **Update ready: restart to
update**. Restart and you're on the new version. Quit instead and it updates
as it closes. Until then, the menu bar (or tray) menu keeps a "Restart to
update" item.

**This is the last time you update by hand.** Install 1.0.16 over your old
aura the same way you installed it (below); your settings and sign-in are
kept. After that, new versions arrive on their own.

- **Mac:** it replaces aura wherever it lives (usually Applications) and
  reopens it. If aura runs from the disk image or from a folder it can't
  write to, it tells you about the new version instead, with a button to
  the download page.
- **Windows:** it runs the new installer silently and reopens aura.
- **Linux:** the AppImage replaces itself. The .deb and .zip can't, so aura
  tells you when a new version is out and opens the download page.

## In 1.0.15

**Videos play in the app.** YouTube videos on an artist's Media tab, and the
ones people send in chat, now play inside aura the same as in a browser,
instead of showing a grey "This content is blocked" box.

## In 1.0.14

**Esc clears the box you're typing in before it leaves full screen.** In
full screen, Esc in a box you're typing in (the player's Search, a chat
message) goes to the box first, the same as outside full screen, instead of
throwing you out of full screen. Once you're out of the box, Esc gets you out
of full screen like before, and F11 still works too.

## In 1.0.13

**No more separate title bar.** On Windows, minimize, maximize and close now
sit in unreleased.world's own top bar, at the top right, the way Spotify does
it; on a Mac the red, yellow and green buttons sit at the top left of the
site. Drag the top of the window to move it, and double-click it to maximize.
The first time you open aura after updating it still has its old title bar;
from the next time you open it, the new one.

**Esc gets you out of full screen.** If aura went full screen (F11, or a
video's full-screen button), press Esc to get your window back. F11 still
works too, and unreleased.world now shows an "Exit full screen" button at the
top while aura is full screen.

## In 1.0.11

**The same new icon on Windows.** The taskbar, Start menu, desktop shortcut
and installer now show the black tile with the pink ring, like the Mac dock.

## In 1.0.10

**A new app icon on Mac.** The dock icon is now the black tile with the pink
ring, the same icon as the unreleased.world app you can install from your
browser. Windows and the menu bar icon are unchanged.

## In 1.0.9

**Closing the window quits aura.** Clicking the X (or the red button on a
Mac) closes the app for real instead of leaving it running in the
background, and your Discord status clears.

**The menu bar icon is the real logo.** It was an empty circle; now it's the
unreleased.world mark (black with the pink ring), on Windows too.

**"Open unreleased.world" in the menu bar works again**, even after the
window was closed.

## In 1.0.8

**No more white bar on Windows.** The title bar is dark now, and the white
File / Edit / View menu strip across the top is gone.

**The Windows download is a real installer again.** Until now
`Aura-win-x64.exe` was a copy that runs from wherever you saved it and never
replaces the installed app, so after "updating", the aura in your Start menu
was still the old one (and the site kept asking you to update). 1.0.8 is the
proper installer: run it and it replaces the old aura.

**Coming from an older aura on Windows?** After installing 1.0.8, open aura
from the Start menu or the new desktop shortcut. Delete any old aura `.exe`
you used to open it from (usually in Downloads or on the desktop), and unpin
the old one from the taskbar.

## In 1.0.7

**Every song shows its own cover on Discord.** Your Discord profile shows the
cover of the exact song you're playing, the same picture you see on the site,
with no more black or missing pictures. That includes singles, which used to
show the artist's picture. Songs without a cover still show the artist's
picture or the unreleased.world logo.

**Click the card to open the song.** On your Discord status, clicking the cover
or the song title opens the song on unreleased.world, and clicking the artist
opens their page.

The app doesn't update itself. Install 1.0.9 over the old version the same way
you installed it (below); your settings and sign-in are kept. On a Mac, the
one-line installer always fetches the newest version.

## macOS — one command, no prompts

```
curl -fsSL https://unreleased.world/install.sh | sh
```

Paste that into Terminal. It picks the right build for your Mac, verifies the
app's signature, installs it and opens it.

macOS is the only platform where the terminal is worth the trouble, so here is
why: these builds are code-signed but not notarized by Apple (notarization needs
a paid Developer account). Anything a **browser** downloads gets tagged with
macOS's quarantine flag, and Gatekeeper refuses to open a non-notarized app
carrying that tag without a trip through System Settings. `curl` never sets the
tag, so there is nothing to approve. The script is short and commented — read it
at https://unreleased.world/install.sh before running it.

**Or download it yourself:** `Aura-mac-arm64.dmg` for Apple
Silicon (M1–M4), `Aura-mac-x64.dmg` for Intel. Drag it to
Applications, double-click, then allow it in **System Settings → Privacy &
Security → "Open Anyway"**. (On macOS 14 and earlier you can right-click → Open
instead. Apple removed that shortcut in macOS 15.)

### "It says the app is damaged"

It isn't. That message means macOS found no valid signature, and it came from
older builds that shipped completely unsigned — which Apple Silicon refuses to
run. **This release is signed**, so downloading it again fixes the problem. If
it somehow persists:

```
xattr -dr com.apple.quarantine "/Applications/Aura.app"
```

## Windows — download and run

Download **`Aura-win-x64.exe`** and run it. That's the whole
install.

The Windows build is unsigned, so SmartScreen shows "Windows protected your PC"
the first time. It is two clicks past: **More info → Run anyway**. The setup
wizard handles the rest.

`Aura-win-ia32.exe` is for 32-bit Windows; take it only if you
know you need it. `Aura-win.exe` bundles both architectures in
one much larger file and is only useful for redistribution.

## Linux

AppImage — runs on any distribution, no install:

```
chmod +x Aura-linux-x86_64.AppImage
./Aura-linux-x86_64.AppImage
```

Debian and Ubuntu:

```
sudo apt install ./Aura-linux-amd64.deb
```

If Discord itself came from Flatpak, its RPC socket lives inside the sandbox and
the app cannot reach it. Link it out once:

```
ln -sf $XDG_RUNTIME_DIR/app/com.discordapp.Discord/discord-ipc-0 $XDG_RUNTIME_DIR/discord-ipc-0
```

## Requirements

- macOS 11 (Big Sur) or newer, Windows 10/11, or a 64-bit Linux desktop
- The **Discord desktop app** running on the same machine — the browser version
  of Discord has no local RPC socket, so presence cannot reach it

Every asset below publishes its sha256. The same checksums are listed at
https://unreleased.world/discord, so you can confirm a download is byte-for-byte
what CI built.
