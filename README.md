```
 ____  ____    ____  ____    _    ____   ____   ____  _
|  _ \/ ___|  |  _ \/ ___|  / \  |  _ \ / ___| |  _ \| | __ _ _   _  ___ _ __
| |_) \___ \  | |_) \___ \ / _ \ | |_) | |     | |_) | |/ _` | | | |/ _ \ '__|
|  _ < ___) | |  __/ ___) / ___ \|  _ <| |___  |  __/| | (_| | |_| |  __/ |
|_| \_\____/  |_|   |____/_/   \_\_| \_\\____| |_|   |_|\__,_|\__, |\___|_|
                                                              |___/
```

A desktop player for Rocksmith 2014 PSARC files — pick a folder, get a
scrollable library of every song you own, then play any chart back with
synchronized audio and a real-time tab highway.

[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=white)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2021-000000?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-7-646CFF?logo=vite&logoColor=white)](https://vitejs.dev/)
[![Platform](https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white)]()
[![AI Generated](https://img.shields.io/badge/AI-100%25%20generated-FF6B6B?logo=anthropic&logoColor=white)]()

---

> [!WARNING]
> **This project is entirely AI-generated.** Every line of source code,
> every commit message, every comment, and this README itself was
> produced by Claude (Anthropic) under direction from a human
> collaborator. The author has not hand-written any of the code shipped
> in this repository. Treat it accordingly: read it, audit it, and
> decide for yourself whether you trust it on your machine.
>
> No warranty is offered or implied. This is a hobby exploration of what
> an AI agent can build end-to-end across a non-trivial Rust + Node +
> React + Canvas2D stack — not a production application.

---

## Features

- **Library scanner** — point at a folder of `.psarc` files and get a
  card grid with cover art, artist, album, year, and per-song
  arrangement pills. Background scan with a progress bar.
- **Audio playback** — Wwise `.wem` audio is decoded to WAV via a
  bundled vgmstream binary and played through a standard `<audio>`
  element. Speed control (0.5×–1.5×) preserves pitch.
- **EOF view** — horizontal-scrolling tab highway. Notes approach a
  fixed playhead from the right with Rocksmith-accurate string colors
  (red / yellow / blue / orange / green / purple). Sustains, bend
  curves, slides, palm mutes, vibrato, harmonics, hammer-ons, taps,
  and chord diagrams all render with their own glyphs.
- **GP view** — paginated Guitar-Pro-style tab notation, one row per
  N measures, with section headers. Flips between EOF and GP via a
  view-toggle button.
- **Multi-arrangement overlay (EOF)** — a row of pill toggles lets you
  layer additional arrangements on top of the primary one. View
  guitar and bass simultaneously, each in its own band with its own
  string count, tuning, and labels.
- **String flip** — toggle between low-E-on-bottom (default tab
  convention) and low-E-on-top.
- **Zoom** — nine zoom levels from 0.125× to 2× scale the highway in
  both EOF and GP views.
- **Difficulty slider** — Rocksmith's dynamic-difficulty levels are
  parsed and exposed; drag the slider to any DD cap to practice a
  simplified version of the chart.
- **Favorites + playlists** — heart any song, group songs into named
  playlists, filter the library by either.
- **Sort by last played** — the library remembers when each song was
  last opened so "Last Played" is a sort option.
- **Persistent settings** — folder, favorites, playlists, last-played
  timestamps, and string-flip preference all survive restarts (saved
  with a 400 ms debounce).

## Project layout

```
rs-psarc-player/
├── src/                            React + TypeScript frontend
│   ├── App.tsx                     Top-level orchestrator (state, scan, persistence)
│   ├── App.css                     All app styles
│   ├── main.tsx                    Vite entry
│   ├── types.ts                    Shared types crossing the Tauri boundary
│   ├── constants.ts                Rocksmith string palette, base MIDI, fonts
│   ├── utils.ts                    Pure helpers (tuning labels, formatters)
│   ├── settings.ts                 Settings defaults + normalization
│   ├── components/
│   │   ├── LibraryGrid.tsx         Card-grid library + favorite/playlist UI
│   │   └── PlayerView.tsx          Player chrome + transport + highway dispatcher
│   └── views/
│       ├── eof.tsx                 EOF (Editor on Fox) horizontal-scroll highway
│       └── gp.tsx                  Paginated Guitar-Pro-style tab view
│
├── src-tauri/                      Rust backend (Tauri 2)
│   ├── src/lib.rs                  Tauri commands: scan_library,
│   │                                 extract_psarc, decode_audio,
│   │                                 load_settings, save_settings
│   ├── src/main.rs                 Tauri entry point
│   ├── Cargo.toml                  Rust dependencies
│   └── icons/                      App icons (Windows, macOS, iOS, Android)
│
├── psarc-worker/                   Node.js child process — PSARC parsing
│   ├── extract.js                  Extract a PSARC + parse every SNG arrangement
│   ├── scan.js                     Fast metadata-only scan for the library grid
│   ├── psarcjs-patch.js            Bug-fixes layered on top of upstream psarcjs
│   ├── setup.js                    Worker bootstrap
│   └── package.json
│
├── vendor/                         Bundled binaries
│   └── vgmstream-cli.exe + DLLs    Wwise .wem → WAV decoder
│
├── public/                         Static assets served by Vite
├── index.html                      HTML shell
├── vite.config.ts                  Vite config
├── tsconfig.json                   TypeScript config
└── package.json                    Frontend dependencies + scripts
```

## Technologies used

**Frontend**

- [React 19](https://react.dev/) + [TypeScript 5.8](https://www.typescriptlang.org/)
- [Vite 7](https://vitejs.dev/) for the dev server / bundler
- HTML5 `<canvas>` 2D context for both highway views (no external
  rendering library — all draw calls are hand-written)
- Plain CSS — no framework

**Desktop shell**

- [Tauri 2](https://tauri.app/) — Rust backend, system webview frontend
- Tauri plugins: `dialog` (folder picker), `fs` (file access),
  `opener`, `protocol-asset` (for `convertFileSrc`)

**Backend / parsing**

- [Rust 2021](https://www.rust-lang.org/) for the Tauri commands
- Crates: `serde` / `serde_json`, `image` + `image_dds` + `ddsfile`
  (for cover-art DDS decoding), `sha2` + `hex` (for stable library keys)
- [Node.js](https://nodejs.org/) child process running the
  [`psarcjs`](https://www.npmjs.com/package/psarcjs) library to read
  PSARC archives and parse SNG charts. PSARC and SNG are proprietary
  binary formats; Rust would have meant reimplementing them, so the
  worker leans on the existing JS implementation.

**Audio**

- [vgmstream](https://github.com/vgmstream/vgmstream) — bundled CLI +
  DLLs for decoding Wwise `.wem` to standard WAV, played by the
  browser's built-in `<audio>` element.

## Building & packaging

Prerequisites: Node.js 20+, Rust (stable), and the Tauri 2 prerequisites
for your platform (see [tauri.app](https://tauri.app/start/prerequisites/)).
Run `npm install` once at the project root, then `cd psarc-worker && npm
install` to set up the worker's dependencies.

| Script                       | What it does                                                  |
|------------------------------|---------------------------------------------------------------|
| `npm run dev`                | Start the Vite dev server                                     |
| `npm run tauri dev`          | Run the desktop app in dev mode (hot reload, dev tools)       |
| `npm run build`              | Type-check + build the frontend bundle (`dist/`)              |
| `npm run build:app`          | Full release build → `src-tauri/target/release/bundle/`       |
| `npm run build:app:debug`    | Same as `build:app` but with debug symbols (faster, larger)   |
| `npm run build:portable`     | Build the executable only, no installer bundle                |
| `npm run package`            | Alias for `build:app`                                         |

`build:app` produces installers for the current platform. On Windows
you'll find a `.msi` and a `.nsis` installer under
`src-tauri/target/release/bundle/`. The bundle includes the vgmstream
binaries and the Node worker (with its `node_modules/`) as Tauri
resources, so end users only need a system Node.js install on `PATH`.

## Version history

The project was built in roughly seven sittings:

| # | Commit    | Theme                                           |
|---|-----------|-------------------------------------------------|
| 1 | Initial   | Tauri + React + Node-worker + vgmstream scaffold |
| 2 | v1        | First end-to-end playback (library + extract + decode + transport) |
| 3 | Canvas2D  | Replaced an SVG-based highway with hand-drawn Canvas2D + rAF |
| 4 | Bends     | Bend curves, sustain bars, four-state note highlighting, icon refresh |
| 5 | Numerals  | Fret-numeral readability pass (monospace digits, drop-shadow) |
| 6 | RS view   | Added the second highway view (perspective Rocksmith-style) |
| 7 | QOL       | Modularized App.tsx, favorites + playlists, RS color palette, string flip, more zooms |

(Run `git log --oneline` to see the full commit messages.)
