<div align="center">

<img src="assets/branding/kiseki-icon-rounded.svg" width="76" height="76" alt="Kiseki" />

# Kiseki

Emby & Jellyfin to mpv, with seamless Bangumi & Trakt sync.

English · [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/PiliPili-Squad/Kiseki?style=flat-square&label=release&color=4c9f85)](https://github.com/PiliPili-Squad/Kiseki/releases)
[![Userscript](https://img.shields.io/badge/userscript-install-3b434f?style=flat-square&logo=tampermonkey&logoColor=white)](https://raw.githubusercontent.com/PiliPili-Squad/Kiseki/main/assets/userscripts/kiseki.user.js)
[![CI](https://img.shields.io/github/actions/workflow/status/PiliPili-Squad/Kiseki/ci-rust.yml?style=flat-square&label=build)](https://github.com/PiliPili-Squad/Kiseki/actions/workflows/ci-rust.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-5c6370?style=flat-square)](LICENSE)

<br />

<p>
  <strong>Keep your own mpv config, shaders, and scripts.</strong><br />
  Kiseki runs in the tray and handles season queues, subtitles, and watch-history sync.
</p>

<p>
  <img src="assets/branding/workflow-dark-en.svg#gh-dark-mode-only" alt="Kiseki local workflow: Emby or Jellyfin through Kiseki and local mpv to Bangumi and Trakt" width="840" />
  <img src="assets/branding/workflow-light-en.svg#gh-light-mode-only" alt="Kiseki local workflow: Emby or Jellyfin through Kiseki and local mpv to Bangumi and Trakt" width="840" />
</p>

</div>

## Features

- **Reliable Bangumi matching** — Resolves split-cour seasons, mislabeled scraper IDs, and same-day releases automatically, with manual `subject_map` overrides and one-click search in the desktop app for rare edge cases.
- **Private collection & history backfill** — Marks collections private by default and automatically backfills prior watched episodes from Emby once sync is enabled for a server.
- **Trakt sync & post-play summaries** — Pushes watched episodes (matched by episode ID with show-level fallback), movies, and resume points to Trakt, with post-play desktop summaries and direct links in Kiseki's **Overview**.
- **Season-wide release lock** — Launches `mpv` on the selected episode immediately while queuing subsequent episodes in your chosen fansub or release, preserving direct `.strm` playback and ASS subtitles.
- **External subtitles & chapters** — Mounts all Emby external subtitles with native titles, carries manual track switches to the next episode, and injects Emby chapters.
- **Resilient mpv session continuity** — Tracks episodes by identity so reordering or removing items from the `mpv` playlist never mis-marks progress, and reconnects over IPC if Kiseki restarts mid-playback.

<details>
<summary>Under the hood: Bangumi matching &amp; season-wide release lock</summary>

- **Bangumi resolution**: Checks manual `subject_map` first → filters non-anime via Emby/TMDB genres (built-in read-only TMDB fallback key) → searches with Emby/TMDB dual air dates (`±2d` → `±15d` → text) and CJK aliases (`JP / CN / TW / HK`) → traverses `Prequel` / `Sequel` and franchise / spin-off relations with 30-day causal pruning → disambiguates same-day episodes with `±1` week drift protection → commits batched `PATCH` updates (handles transient `429`/`5xx` retries with legacy search failover on `503`).
- **Season-wide release lock**: Auto-detects `AlternateMediaSources` and falls back through parameterized episode naming templates, raw derivations, release fingerprints, and built-in priority tags, with per-episode `PlaySessionId` and 302 pre-resolution.

</details>

## Positioning

Kiseki drives your existing local `mpv` over JSON IPC (keeping your `mpv.conf`, shaders, and scripts untouched instead of bundling a closed player) and handles playback handoff and matching locally in the browser — no media server admin access, plugins, or per-server webhooks required (works with browser-accessible Emby servers, plus experimental Jellyfin support). Progress write-back and watch-history sync trigger on desktop playback; if you mainly watch across mobile or living-room devices, a server-side webhook sync tool is a better fit.

## Quick Start

**Requirements:** a local player (`mpv` recommended, or `IINA` on macOS) and a userscript manager (Tampermonkey or Violentmonkey).

1. **Install Kiseki** — Download for Windows, macOS, or Linux from [Releases](https://github.com/PiliPili-Squad/Kiseki/releases).
2. **Add the userscript** — Click to install [`kiseki.user.js`](https://raw.githubusercontent.com/PiliPili-Squad/Kiseki/main/assets/userscripts/kiseki.user.js) in your userscript manager.
3. **Configure once, then play** — Open Kiseki to pick your player (and optionally connect Bangumi or Trakt), then play as usual in the Emby or Jellyfin web UI. Closing the window leaves Kiseki running in the tray.

The local bridge listens only on `127.0.0.1:58000`, with secret redaction in logs enabled by default.

<details>
<summary>First launch blocked by macOS or Windows?</summary>

Release builds are currently unsigned:

- **macOS** ("Kiseki is damaged and can't be opened"): clear the quarantine flag once:
  ```bash
  sudo xattr -dr com.apple.quarantine /Applications/Kiseki.app
  ```
- **Windows**: choose **More info → Run anyway** in SmartScreen. Extract portable builds outside `C:\Program Files\` so local `config/` and `data/` folders stay writable.

</details>

## Compatibility

| Combination | Support |
| --- | --- |
| **Emby** + **mpv** (Windows, macOS, Linux) or **IINA** (macOS) | **Full** — live progress, async season queue, external subtitles & chapters |
| **Jellyfin** + **mpv** or **IINA** | **Experimental** — playback and write-back work; some server features vary |
| **PotPlayer · VLC · MPC-HC · DandanPlay** | **Basic** — launch and on-exit progress write-back |

<details>
<summary>Headless CLI, config paths &amp; building from source</summary>

```bash
./kiseki                                                 # Start local bridge on 127.0.0.1:58000
./kiseki trakt-auth                                      # Trakt Device Code auth (requires TRAKT_CLIENT_ID or [trakt].client_id)
./kiseki bgm-mark-played --subject-id <id> --ep <ep>     # Manually mark a Bangumi episode watched
```

- Config & data: `~/.config/kiseki` & `~/.local/share/kiseki` (macOS/Linux), `%APPDATA%\kiseki` & `%LOCALAPPDATA%\kiseki` (Windows; portable builds use `config/` and `data/` beside the executable). Logs: `<data-dir>/log/kiseki.log`.
- Build from source: `cargo build --release` builds the CLI (Rust `1.89+`); the desktop GUI builds from `etlp-gui/` (Node.js + Tauri v2).

</details>

## Acknowledgements

- [PiliPili-Team/etlp](https://github.com/PiliPili-Team/etlp) — Upstream predecessor from which Kiseki evolved.
- [@kjtsune/embyToLocalPlayer](https://github.com/kjtsune/embyToLocalPlayer) — Original inspiration and browser bridge protocol.

## License

[GNU General Public License v3.0](LICENSE) (`GPL-3.0-or-later`).
