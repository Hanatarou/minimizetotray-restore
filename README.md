# MinimizeToTray Restore

[![Release](https://img.shields.io/github/v/release/Hanatarou/minimizetotray-restore)](https://github.com/Hanatarou/minimizetotray-restore/releases/latest)
[![Build](https://img.shields.io/github/actions/workflow/status/Hanatarou/minimizetotray-restore/release.yml)](https://github.com/Hanatarou/minimizetotray-restore/actions)
[![Downloads (all releases)](https://img.shields.io/github/downloads/Hanatarou/minimizetotray-restore/total?label=downloads%20%28all%29)](https://github.com/Hanatarou/minimizetotray-restore/releases)
[![Downloads (latest release)](https://img.shields.io/github/downloads/Hanatarou/minimizetotray-restore/latest/total?label=downloads%20%28latest%29)](https://github.com/Hanatarou/minimizetotray-restore/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Hanatarou/minimizetotray-restore)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows-blue)
![Language](https://img.shields.io/github/languages/top/Hanatarou/minimizetotray-restore)
![Thunderbird](https://img.shields.io/badge/Thunderbird-154%2B-0a84ff)

## 🤖 A Note on AI Usage

I built this project alone, as a personal project, with substantial help from AI tools — Z.ai (GLM) and Claude. I believe knowledge only survives past us if it's shared, and that's the spirit behind releasing this for free.

I did this on my own time and dime, covering all costs myself, without asking anyone for donations.

Just as I respect opinions against the use of AI, I expect the use of AI here — as a tool that helped me build this project — to be respected in return. Disrespect toward this work, toward me, or toward anyone else involved will not be tolerated.

All AI-generated content is reviewed and validated by me before being committed — I stand behind every decision to include code in this repository, regardless of how it was originally written. This project is still provided as-is, under the MIT license below, with no warranty of any kind.

If you're uncomfortable with AI-assisted code for any reason, you are under no obligation to use, contribute to, or engage with this project. No hard feelings — just move on.

For everyone else: bug reports and PRs are evaluated on their merits (does it work, is it correct), not on how the code was produced.

## 📖 What it does

Restores the classic "minimize to tray" behavior that Thunderbird removed in
version 154, using the same native Windows OS integration API
(`nsIMessengerWindowsIntegration`) Thunderbird itself uses internally for its
"Close to Tray" feature.

**Windows only.** This relies on a Windows-specific native interface that
doesn't exist on Linux or macOS builds of Thunderbird — the add-on detects
the platform and does nothing on non-Windows systems.

## Features

- **Minimize to tray** — clicking the minimize button hides Thunderbird to
  the system tray instead of the taskbar.
- **Start minimized** (optional) — Thunderbird starts hidden in the tray,
  with no window flash from the second restart onward.
- **Optional native Close to Tray** — off by default, so the close (X)
  button keeps quitting Thunderbird as usual.
- **Tray tooltip with unread counts per account** (e.g.
  "work: 3\npersonal: 12"), kept correct even through Thunderbird's own
  native tray icon updates.
- **Taskbar badge sync** — the unread badge on the Windows taskbar icon is
  repainted with the same count as the tray icon.
- Works around a Thunderbird core bug where the message pane / thread pane
  split resets when the window starts hidden (classic and wide layouts).

**What counts as unread:** every folder of every account, except Trash, Junk,
Drafts, Sent, Templates, Outbox and Archives (with their subfolders) and saved
searches. The option "Count unread mail in the Inbox only" (off by default)
narrows this to each account's Inbox, without its subfolders. Windows limits the tooltip length: accounts that don't fit are summed
in a final "… +N" line.

**Thunderbird's own settings:** the options "Start Thunderbird minimized
to the tray" and "Also minimize to tray when closing the window (X)" are the
same settings as Thunderbird's own
"Start in tray" and "Close to Tray" (Settings → General). A change in either
place is carried over to the other at once, and nothing is restored when the
add-on is disabled or removed: Thunderbird keeps the last values. Thunderbird
itself only honors "Start in tray" together with "Close to Tray" (its box is
greyed out otherwise); the add-on's "start minimized" also works without it.

## Installation

1. Download the latest `.xpi` from the [Releases](../../releases) page.
2. In Thunderbird: **Tools/hamburger menu → Add-ons and Themes → gear icon
   → Install Add-on From File...** and select the downloaded `.xpi`.
3. Open the add-on's **Options** to enable "Start minimized" if you want it.

## Building from source

This is the recipe the release workflow uses; on the same sources it produces
the same bytes, so the published SHA-256 can be checked.

```sh
git clone https://github.com/Hanatarou/minimizetotray-restore.git
cd minimizetotray-restore
export TZ=UTC LC_ALL=C
find manifest.json background.js _locales api options icons \
  -exec touch -d '@946684800' {} +
zip -X minimizetotray-restore.xpi manifest.json background.js \
  $(find _locales api options icons -type f | sort)
```

Tests (Node 20 or later, no dependencies): `node --test tests/run.mjs`

Pushing a `v*` tag triggers the [Build XPI](.github/workflows/release.yml)
workflow, which runs the tests and attaches
`minimizetotray-restore-v<version>.xpi` and its
`minimizetotray-restore-v<version>.xpi.sha256.txt` checksum to the release.

## How it works

Uses a [WebExtension Experiment](https://webextension-api.thunderbird.net/en/latest/how-to/experiments.html)
to call `nsIMessengerWindowsIntegration.hideWindow()` and
`nsIMessengerOSIntegration.updateUnreadCount()` — the same internal
services Thunderbird's own tray integration uses.

For "start minimized" with zero flash, the add-on temporarily enables the
native `mail.closeToTray` / `mail.closeToTray.startInTray` prefs right
before Thunderbird quits, then disables `mail.closeToTray` again once
running, so the close (X) button keeps its normal behavior unless "Also
minimize to tray when closing the window (X)" is explicitly enabled. That is
the only time the two settings differ, and the add-on recognizes it when it
starts.

For the tray tooltip, Thunderbird's own `MailNotificationManager` writes its
own count and generic tooltip to the same tray icon, asynchronously and
sometimes several times in a row at startup. Rather than guessing a delay, the
add-on wraps `MailNotificationManager._updateUnreadCount()` and re-applies its
state right after each native write; the wrapper is removed on
disable/uninstall/update. The red-dot icon itself is Thunderbird's built-in
`IDI_MAILBIFF` resource, shown whenever the count is greater than zero.

The Windows taskbar overlay badge is repainted with the same count through
Thunderbird's own `WinUnreadBadge` module, honoring `mail.biff.show_badge`.

One build covers Thunderbird 154–158 and 159+, where the native signatures
differ: XPConnect ignores the extra argument on older versions, and the badge
module's parameter count tells whether it needs a badge image.

## Known limitations

- If Thunderbird is updated past the newest version this add-on declares
  support for (`strict_max_version` in `manifest.json`), Thunderbird disables
  the add-on until a compatible version is installed. With "Start minimized"
  on and "Also minimize to tray when closing the window (X)" off,
  Thunderbird's own "Close to Tray" can then stay on, because the add-on had turned it on for the next
  start. Turn it off in Thunderbird's settings or install the new version.
- The add-on depends on internal parts of Thunderbird (a WebExtension
  Experiment), which can change between versions.

## Author

- **Author**: Bruno Eduardo, https://github.com/Hanatarou

## License

MIT — see [LICENSE](./LICENSE).
