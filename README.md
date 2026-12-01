<p align="center">
  <img src="public/logo.png" width="96" alt="CronoStream logo">
</p>

<h1 align="center">CronoStream</h1>

<p align="center">
  <b>The memories that matter, on one timeline. Private, local, free.</b><br>
  Photos, videos, voice recordings, documents, emails and diary entries, sorted by the moment they happened.
</p>

<p align="center">
  <a href="https://github.com/Felixhome26/cronostream/releases/latest"><b>Download</b></a> ·
  <a href="https://felixheck.de/cronostream/en/">Website</a> ·
  <a href="https://felixheck.de/cronostream/en/help/">Tutorials &amp; FAQ</a>
</p>

<p align="center">
  <img src=".github/media/timeline.gif" width="800" alt="Zooming from years down to a single day on the CronoStream timeline">
</p>

## Why CronoStream?

Decades of memories are scattered across old drives, USB sticks, phone backups and mail archives, and so they rarely get looked at. CronoStream is not an index for that whole pile. You pick what really counts (the best photos and videos, voice messages, letters, diary entries) and it lines them up by **time**, side by side on one timeline: a curated timeline of your life. My own has about 5,700 files.

- 🔒 **Everything stays on your computer.** No account, no cloud, no upload, no tracking.
- 🛡️ **Your originals are never touched.** CronoStream works on copies inside a normal folder you can back up, move or open on another machine.
- ↩️ **Nearly everything can be undone.** Every change is logged and reversible, so you can tidy up without fear.

## Features

- **One timeline for all file types:** photos, videos, audio, PDFs and office documents, emails (`.eml` and Outlook `.msg`), fax TIFFs, diary entries.
- **Zoom from decades down to hours**, with a magnifier lens, lanes that appear only where there is content, and stacks that keep tens of thousands of files readable.
- **Smart dating:** dates come from metadata, file names and folders. A review window, batch correction with time offsets and drag-to-redate let you fix them. The optional AI dating goes through your clipboard: the app itself never contacts an AI, and you decide what to paste and where.
- **Full-text search** across file names, notes, PDFs, documents and emails, with an optional date range.
- **Life phases:** mark periods like "University" or "Living in Berlin" as coloured bars on the timeline.
- **Duplicate detection, backup and archive check, trash, print export.**
- **Write diary entries and record audio/video** straight onto the timeline.
- **Multiple streams:** one for the family, one for work, one just for old documents.
- Interface in **English, German and Spanish**.

<p align="center">
  <img src=".github/media/overview.png" width="800" alt="One year on the CronoStream timeline: life phases, documents, images, videos and audio">
</p>

## Download

| System | Download | Notes |
|---|---|---|
| **Linux** (64-bit) | [AppImage](https://github.com/Felixhome26/cronostream/releases/latest) | No installation: make it executable and run it. Ubuntu 24.04 / Linux Mint 22 or newer. |
| **Windows** (64-bit) | [Installer](https://github.com/Felixhome26/cronostream/releases/latest) | Not code-signed yet. If SmartScreen warns you, click *More info → Run anyway*. |
| macOS | – | Not available yet. |

Checksums are in `SHA256SUMS.txt` next to each release. The same files are on the [website](https://felixheck.de/cronostream/en/#download).

## Privacy

CronoStream contains no analytics and sends none of your data anywhere. Its only network request is a once-a-day update check that downloads the latest version number. You can switch it off under *Settings → About CronoStream → Updates*. A small internal media server listens only on your own machine (localhost), secured with a random key, to show thumbnails and videos in the app.

## Feedback & bugs

This is an early release, and feedback is very welcome.

- 🐞 Bug or idea: [open an issue](https://github.com/Felixhome26/cronostream/issues/new/choose)
- ✉️ Prefer email: contact@cronostream.app

## Support

CronoStream is free and will stay free. If it helps you, you can [buy me a coffee](https://buymeacoffee.com/felixheck) ☕ or simply star this repo ⭐. That helps others find it.

## Development

Built with [Tauri](https://tauri.app/), React and TypeScript. Developer notes (in German): [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

This repository contains the source of the latest published version.

## Licence

CronoStream is free software under the **European Union Public Licence 1.2** (EUPL-1.2), see [`LICENSE`](LICENSE). The EUPL is equally valid in all official EU languages: [official texts](https://interoperable-europe.ec.europa.eu/collection/eupl/eupl-text-eupl-12).

Copyright © 2026 Felix Heck.
