# YouTube Document PiP

A lightweight Manifest V3 Chrome extension that brings [Document Picture-in-Picture](https://developer.mozilla.org/en-US/docs/Web/API/Document_Picture-in-Picture_API) to YouTube watch pages with live caption mirroring, Music Mode, synced Lyrics, and a compact Island Mode.

## Features

- **Document Picture-in-Picture**: Pops the YouTube video out into an always-on-top floating window on watch pages (excluding Shorts), remembering your preferred window size and settings via `chrome.storage`.
- **Live Caption Mirroring**: Mirrors YouTube captions into the PiP window with selectable sizes (`S`, `M`, `L`).
- **Player Controls**: Play/pause, seek bar, volume/mute, playback speed (`1x`, `1.25x`, `1.5x`, `2x`), and YouTube captions toggle.
- **Music Mode**: Switches to a music-player layout with thumbnail artwork and a live Web Audio API (`AnalyserNode`) visualizer.
- **Lyrics View**: Fetches/captures YouTube timed-text tracks (`json3` / XML) in Music Mode and highlights the active line in sync with playback.
- **Island Mode**: Collapses the PiP window into a compact `340×64` floating pill with hover controls and automatic window snapping.

## Keyboard Shortcuts

Inside the PiP window (`Alt+P` also toggles PiP from the YouTube tab):

| Key | Action |
| --- | --- |
| `Alt + P` | Toggle PiP window |
| `Esc` | Close PiP window |
| `Space` / `K` | Play / Pause |
| `←` / `→` | Seek `-5s` / `+5s` |
| `J` / `L` | Seek `-10s` / `+10s` |
| `M` | Mute / Unmute |
| `C` | Toggle YouTube captions |
| `V` | Switch Video / Music mode |
| `Y` | Toggle Lyrics view |
| `I` | Toggle Island mode |

## Installation (Load Unpacked)

1. Open `chrome://extensions/` in Chrome (or another Chromium browser supporting the Document Picture-in-Picture API).
2. Enable **Developer mode** in the top-right corner.
3. Click **Load unpacked** and select this `Extension` folder.

## Project Structure

- `manifest.json` — Extension configuration (Manifest V3, `storage` permission, YouTube content scripts).
- `content.js` — YouTube player button injection, Document PiP window lifecycle, controls, caption mirroring, audio visualizer, and shortcuts.
- `page-bridge.js` — `MAIN` world script that reads and caches YouTube caption/timed-text tracks for Lyrics view.
- `background.js` — Service worker handling `SNAP_PIP_WINDOW` bounds updates via `chrome.windows.update`.
- `pip.css` — Styling for the Document PiP window, Music Mode, Lyrics view, and Island Mode.
- `icons/` — Extension icons (`icon16.png`, `icon48.png`, `icon128.png`).

