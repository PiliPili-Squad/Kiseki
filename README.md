<div align="center">

<img src="assets/branding/kiseki-icon.svg" width="76" height="76" alt="Kiseki" />

# Kiseki

Emby & Jellyfin to mpv, with seamless Bangumi & Trakt sync.

English · [简体中文](README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/PiliPili-Squad/Kiseki?style=flat-square&label=release&color=4c9f85)](https://github.com/PiliPili-Squad/Kiseki/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/PiliPili-Squad/Kiseki/ci-rust.yml?style=flat-square&label=build)](https://github.com/PiliPili-Squad/Kiseki/actions/workflows/ci-rust.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-5c6370?style=flat-square)](LICENSE)

</div>

**Keep your own `mpv` config, shaders, and scripts.** Kiseki runs in the tray (~7 MB idle RAM) and handles season queues, subtitles, and watch-history sync for you.

## Features

- **Bangumi sync that actually holds up** — Resolves split-cour seasons, mislabeled scraper IDs, and same-day releases automatically, with `subject_map` overrides and one-click search for rare edge cases.
- **Safe, private history backfill** — Keeps collections private by default, never overwrites *Dropped*, and backfills prior watched episodes from Emby automatically.
- **Trakt push sync & post-play summaries** — Pushes watched episodes, movies, and resume points to Trakt by episode ID, with desktop sync summaries and direct links in the Overview.
- **Season-wide release lock** — Launches your local `mpv` on episode 1 immediately while queuing the rest of the season in your chosen fansub or release, preserving direct `.strm` playback and ASS subtitles.
- **Subtitles & chapters that remember** — Mounts all Emby external subtitles with native titles, carries manual track switches to the next episode, and injects Emby chapters.
- **Resilient mpv session continuity** — Tracks episodes by identity so reordering or deleting in `mpv` never mis-marks progress, and reconnects over IPC if Kiseki restarts mid-playback.

<details>
<summary>Under the hood: Bangumi matching &amp; season-wide release lock</summary>

- **Bangumi resolution**: Checks manual `subject_map` first → filters non-anime via Emby/TMDB genres (built-in read-only TMDB fallback key) → searches with Emby/TMDB dual air dates (`±2d` → `±15d` → text) and CJK aliases (`JP / CN / TW / HK`) → traverses `Prequel` / `Sequel` and cross-worldview relations with 30-day causal pruning → disambiguates same-day episodes with `±1` week drift protection → commits batched `PATCH` updates (automatic legacy read failover when Bangumi v0 returns `503`).
- **Season-wide release lock**: Auto-detects `AlternateMediaSources` and falls back through parameterized episode naming templates, raw derivations, release fingerprints, and built-in priority tags, with per-episode `PlaySessionId` and 302 pre-resolution.

</details>

## Quick Start

**Before you start:** install a local player (`mpv` recommended, or `IINA` on macOS) and a browser userscript manager ([Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/)).

1. **Install Kiseki** — Download for Windows, macOS, or Linux from [Releases](https://github.com/PiliPili-Squad/Kiseki/releases).
2. **Add the userscript** — Install [Kiseki on Greasy Fork](https://greasyfork.org/en/scripts/584775-kiseki) in your userscript manager.
3. **Open Kiseki once, then play as usual** — Pick your player on the **Player** page (and optionally connect **Bangumi** or **Trakt**), then click play in Emby or Jellyfin. Closing Kiseki's window leaves it running in the tray.

Kiseki runs strictly locally on `127.0.0.1:58000` with secret redaction in logs enabled by default.

<details>
<summary>First launch blocked by macOS or Windows?</summary>

Release builds are currently unsigned:

- **macOS** ("Kiseki is damaged and can't be opened"): clear the quarantine flag once:
  ```bash
  sudo xattr -dr com.apple.quarantine /Applications/Kiseki.app
  ```
- **Windows**: choose **More info → Run anyway** in SmartScreen and allow Firewall access. Extract portable builds outside `C:\Program Files\` so local config/data folders stay writable.

</details>

## Compatibility

| Combination | Support |
| --- | --- |
| **Emby** + **mpv** (Windows, macOS, Linux) or **IINA** (macOS) | **Full** — live progress, async season queue, external subtitles & chapters |
| **Jellyfin** + **mpv** or **IINA** | **Experimental** — playback and write-back work; some server features vary |
| **PotPlayer · VLC · MPC-HC · DandanPlay** | **Basic** — launch and on-exit progress write-back |

<details>
<summary>Headless CLI (etlp), config paths &amp; building from source</summary>

The headless CLI binary retains the upstream `etlp` name (`etlp-*` archives in Releases):

```bash
./etlp                                                 # Start local bridge on 127.0.0.1:58000
./etlp trakt-auth                                      # Complete Trakt Device Code authorization
./etlp bgm-mark-played --subject-id <id> --ep <ep>     # Manually mark a Bangumi episode watched
```

- Config & data: `~/.config/kiseki` & `~/.local/share/kiseki` (macOS/Linux), `%APPDATA%\kiseki` & `%LOCALAPPDATA%\kiseki` (Windows). Logs: `log/kiseki.log`.
- Full configuration reference (`path_map`, `subject_map`, troubleshooting): [Wiki](https://github.com/PiliPili-Squad/Kiseki/wiki)
- Build from source: `cargo build --release` builds the CLI (Rust `1.89+`); the desktop GUI builds from `etlp-gui/` (Node.js + Tauri v2).

</details>

## Acknowledgements

- [PiliPili-Team/etlp](https://github.com/PiliPili-Team/etlp) — Upstream predecessor from which Kiseki evolved.
- [@kjtsune/embyToLocalPlayer](https://github.com/kjtsune/embyToLocalPlayer) — Original inspiration and browser bridge protocol.

## License

[GNU General Public License v3.0](LICENSE) (`GPL-3.0-or-later`).
