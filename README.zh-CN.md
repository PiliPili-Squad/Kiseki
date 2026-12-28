<div align="center">

<img src="assets/branding/kiseki-icon-rounded.svg" width="76" height="76" alt="Kiseki" />

# Kiseki

在本地 mpv 观看 Emby / Jellyfin，自动同步 Bangumi 与 Trakt 观看记录。

[English](README.md) · 简体中文

[![Release](https://img.shields.io/github/v/release/PiliPili-Squad/Kiseki?style=flat-square&label=release&color=4c9f85)](https://github.com/PiliPili-Squad/Kiseki/releases)
[![Userscript](https://img.shields.io/badge/userscript-install-3b434f?style=flat-square&logo=tampermonkey&logoColor=white)](https://raw.githubusercontent.com/PiliPili-Squad/Kiseki/main/assets/userscripts/kiseki.user.js)
[![CI](https://img.shields.io/github/actions/workflow/status/PiliPili-Squad/Kiseki/ci-rust.yml?style=flat-square&label=build)](https://github.com/PiliPili-Squad/Kiseki/actions/workflows/ci-rust.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-5c6370?style=flat-square)](LICENSE)

<br />

<p>
  <strong>保留你原有的 mpv 配置、着色器与脚本。</strong><br />
  Kiseki 常驻系统托盘，自动接管整季同版本队列、外挂字幕衔接与追番进度同步。
</p>

<p>
  <img src="assets/branding/workflow-dark-zh.svg#gh-dark-mode-only" alt="Kiseki 本地工作流：Emby / Jellyfin 网页端经由 Kiseki 唤起本地 mpv，并回写 Emby 与同步 Bangumi / Trakt" width="840" />
  <img src="assets/branding/workflow-light-zh.svg#gh-light-mode-only" alt="Kiseki 本地工作流：Emby / Jellyfin 网页端经由 Kiseki 唤起本地 mpv，并回写 Emby 与同步 Bangumi / Trakt" width="840" />
</p>

</div>

## 核心特性

- **高容错 Bangumi 自动匹配** — 自动处理多季拆条目、刮削器错标 ID 与同日多更；极少数边界情况支持在桌面端通过 `subject_map` 手动映射或一键搜索兜底。
- **私密收藏与历史回补** — 默认私密收藏，为媒体服务器启用同步后自动回补 Emby 中此前已看的剧集。
- **Trakt 单向同步与播后汇总** — 向 Trakt 推送已看剧集（优先按单集 ID 匹配）、电影及续播位置，播完提供桌面端汇总与 Kiseki「概览」页直达链接。
- **整季锁定同一发行组** — 点播当前集立刻拉起 `mpv`，后台按你选定的压制组/字幕组补全后续剧集队列，保留 `.strm` 直链播放与 ASS 特效字幕。
- **外挂字幕衔接与章节注入** — 完整挂载 Emby 外挂字幕并保留原始标题，切集自动延续你手动切换的字幕轨，并注入 Emby 章节标记。
- **重启也不断的 `mpv` 会话** — 按剧集身份追踪进度，在 `mpv` 播放列表内随意调序或移除剧集也不会串集错标；中途重启 Kiseki 后自动重连仍在运行的 `mpv` IPC。

<details>
<summary>实现机制：Bangumi 匹配链路与整季锁定同一发行组</summary>

- **Bangumi 匹配**：优先命中手动 `subject_map` → 通过 Emby/TMDB 流派过滤非动画（内置只读 TMDB 兜底 Key）→ 融合 Emby/TMDB 双源首播日与日 / 简 / 繁 / 港别名三级检索（`±2 天` → `±15 天` → 纯文本）→ 沿「前传 / 续集」及跨世界观关系图谱遍历并做 30 天因果剪枝 → 同日多集消歧与 `±1` 周漂移保护 → 分批 `PATCH` 提交（覆盖 `429`/`5xx` 瞬态重试，v0 搜索返回 `503` 时自动切换旧版接口兜底）。
- **整季锁定同一发行组**：自动探测服务端 `AlternateMediaSources`，依次通过参数化剧集命名模板、Raw 原档衍生、版本指纹与内置偏好标签逐级回退；为各集分配独立 `PlaySessionId` 防 403，并预解析 302 重定向。

</details>

## 定位与边界

Kiseki 通过 JSON IPC 接入你本地既有的 `mpv`（完整保留 `mpv.conf`、着色器与脚本，不打包封闭播放器），并在浏览器内本地拦截起播与完成匹配——无需媒体服务器管理员权限，也无需逐服配置插件或 Webhook（适用于允许网页端访问的 Emby，Jellyfin 为实验性支持）。进度回写与追番同步在电脑播放时触发；如果你主要在手机、电视等多端观看，服务端同步类工具会更合适。

## 快速开始

**前置准备：** 本地播放器（推荐 `mpv`，macOS 也可用 `IINA`）与浏览器脚本管理器（Tampermonkey 或 Violentmonkey）。

1. **安装 Kiseki** — 前往 [发布页](https://github.com/PiliPili-Squad/Kiseki/releases) 下载对应平台版本。
2. **安装油猴脚本** — 点击一键安装 [`kiseki.user.js`](https://raw.githubusercontent.com/PiliPili-Squad/Kiseki/main/assets/userscripts/kiseki.user.js)（需已启用脚本管理器）。
3. **首次配置并点播** — 打开 Kiseki 选好播放器（按需配置 Bangumi / Trakt），之后在 Emby / Jellyfin 网页端正常点播即可；关闭窗口后留在系统托盘运行。

Kiseki 仅在本地监听 `127.0.0.1:58000`，日志默认自动脱敏。

<details>
<summary>首次启动被 macOS 或 Windows 拦截？</summary>

发布包目前未进行代码签名：

- **macOS**（提示「已损坏，无法打开」）：运行一次命令移除隔离属性即可：
  ```bash
  sudo xattr -dr com.apple.quarantine /Applications/Kiseki.app
  ```
- **Windows**：SmartScreen 选择「更多信息 → 仍要运行」；便携版请解压至 `C:\Program Files\` 以外的可写目录，以便本地 `config/` 与 `data/` 目录可写。

</details>

## 兼容说明

| 组合 | 支持程度 |
| --- | --- |
| **Emby** + **mpv**（Windows / macOS / Linux）或 **IINA**（macOS） | **完整支持** — 实时进度、异步整季队列、全量外挂字幕与章节 |
| **Jellyfin** + **mpv** 或 **IINA** | **实验性支持** — 基础播放与进度回写可用，部分服务端特性有差异 |
| **PotPlayer · VLC · MPC-HC · DandanPlay** | **基础支持** — 拉起播放与退出时回写进度 |

<details>
<summary>无界面 CLI、配置路径与源码构建</summary>

```bash
./kiseki                                                 # 启动本地服务（默认 127.0.0.1:58000）
./kiseki trakt-auth                                      # Trakt Device Code 授权（需先配置 TRAKT_CLIENT_ID 或 [trakt].client_id）
./kiseki bgm-mark-played --subject-id <id> --ep <ep>     # 手动标记 Bangumi 指定剧集已看
```

- 配置与数据目录：macOS / Linux 为 `~/.config/kiseki` 与 `~/.local/share/kiseki`，Windows 为 `%APPDATA%\kiseki` 与 `%LOCALAPPDATA%\kiseki`（便携版位于程序同级的 `config/` 与 `data/`）；日志位于 `<data-dir>/log/kiseki.log`。
- 源码构建：根目录 `cargo build --release` 构建 CLI（需 Rust `1.89+`）；桌面端在 `etlp-gui/` 目录下构建（需 Node.js 与 Tauri v2 环境）。

</details>

## 致谢

- [PiliPili-Team/etlp](https://github.com/PiliPili-Team/etlp) — Kiseki 的前身与上游项目。
- [@kjtsune/embyToLocalPlayer](https://github.com/kjtsune/embyToLocalPlayer) — 本项目的灵感来源与浏览器通信协议基础。

## 开源协议

[GNU General Public License v3.0](LICENSE)（`GPL-3.0-or-later`）。
