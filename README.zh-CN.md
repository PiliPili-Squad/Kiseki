<div align="center">

<img src="assets/branding/kiseki-icon.svg" width="76" height="76" alt="Kiseki" />

# Kiseki

在本地 mpv 顺滑观看 Emby / Jellyfin，自动同步 Bangumi 与 Trakt 追番进度。

[English](README.md) · 简体中文

[![Release](https://img.shields.io/github/v/release/PiliPili-Squad/Kiseki?style=flat-square&label=release&color=4c9f85)](https://github.com/PiliPili-Squad/Kiseki/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/PiliPili-Squad/Kiseki/ci-rust.yml?style=flat-square&label=build)](https://github.com/PiliPili-Squad/Kiseki/actions/workflows/ci-rust.yml)
[![License](https://img.shields.io/badge/license-GPL--3.0-5c6370?style=flat-square)](LICENSE)

</div>

**保留你自己的 `mpv` 配置、着色器与脚本。** Kiseki 驻留在系统托盘（后台常驻内存约 7 MB），帮你处理好整季播放队列、字幕衔接与追番同步。

## 核心特性

- **经得起复杂片库考验的 Bangumi 同步** — 自动处理多季拆条目、刮削器错标 ID 与同日多更；极少数边界情况提供 `subject_map` 手动映射与一键搜索兜底。
- **私密、安全的历史回补** — 默认私密收藏，绝不覆盖“抛弃”状态，并自动回补 Emby 中此前已看的剧集。
- **Trakt 单向同步与播后汇总** — 按单集 ID 推送已看剧集、电影及未完播续播位置，播完提供桌面汇总通知与概览页直达链接。
- **整季锁定同一发行组** — 点下第 1 集立刻拉起 `mpv`，后台按你选定的压制组/字幕组补全整季队列，保留 `.strm` 直链与内封 ASS 特效字幕。
- **记住偏好的外挂字幕与章节** — 完整挂载 Emby 外挂字幕并保留原始标题，切集自动延续你手动切换的字幕轨，并支持注入 Emby 片头片尾章节。
- **不断档的 `mpv` 会话连续性** — 按剧集身份追踪进度，在 `mpv` 内随意删集或调序也不会串集错标；中途关闭或更新重启 Kiseki 后自动重连仍在运行的 `mpv` IPC。

<details>
<summary>实现机制：Bangumi 匹配链路与同版本回退</summary>

- **Bangumi 匹配**：优先命中手动 `subject_map` → 通过 Emby/TMDB 流派过滤非动画（内置公开只读 TMDB 兜底 Key）→ 融合 Emby/TMDB 双源首播日与中日繁港别名三级检索（`±2 天` → `±15 天` → 纯文本）→ 沿 `前传 / 续集` 及跨世界观关系图谱遍历并做 30 天因果剪枝 → 同日多集消歧与 `±1` 周跨周漂移保护 → 分块 `PATCH` 批量提交（v0 接口返回 `503` 时自动切换旧版读取兜底）。
- **整季锁定发行组**：自动探测服务端 `AlternateMediaSources`，依次通过剧集命名模板、Raw 原档衍生、版本指纹与内置偏好标签逐级回退；为各集分配独立 `PlaySessionId` 防 403，并预解析 302 重定向。

</details>

## 快速开始

**开始之前：** 准备好本地播放器（推荐 `mpv`，macOS 可用 `IINA`）与浏览器脚本管理器（[Tampermonkey](https://www.tampermonkey.net/) 或 [Violentmonkey](https://violentmonkey.github.io/)）。

1. **安装 Kiseki** — 前往 [Releases](https://github.com/PiliPili-Squad/Kiseki/releases) 下载对应平台版本（Windows / macOS / Linux）。
2. **安装油猴脚本** — 在脚本管理器中安装 [Greasy Fork · Kiseki](https://greasyfork.org/zh-CN/scripts/584775-kiseki)。
3. **打开配一次，之后照常点播** — 在 **「播放器」** 页面选好播放器（按需连接 **Bangumi** 或 **Trakt**），随后回到 Emby / Jellyfin 正常点击播放即可。关闭窗口后 Kiseki 会自动留在系统托盘运行。

Kiseki 仅在本地监听 `127.0.0.1:58000`，日志默认自动脱敏。

<details>
<summary>首次启动被 macOS 或 Windows 拦截？</summary>

发布包目前未使用商业代码签名：

- **macOS**（提示“已损坏，无法打开”）：运行一次命令移除隔离属性即可：
  ```bash
  sudo xattr -dr com.apple.quarantine /Applications/Kiseki.app
  ```
- **Windows**：SmartScreen 选择 **「更多信息 → 仍要运行」** 并允许防火墙访问；便携版请解压至 `C:\Program Files\` 以外的可写目录。

</details>

## 兼容说明

| 组合 | 支持程度 |
| --- | --- |
| **Emby** + **mpv**（Windows / macOS / Linux）或 **IINA**（macOS） | **完整支持** — 实时进度、异步整季队列、全量外挂字幕与章节 |
| **Jellyfin** + **mpv** 或 **IINA** | **实验性支持** — 基础播放与进度回写可用，部分服务端特性有差异 |
| **PotPlayer · VLC · MPC-HC · DandanPlay** | **基础支持** — 拉起播放与退出时回写进度 |

<details>
<summary>无界面 CLI（etlp）、配置路径与源码构建</summary>

无界面 CLI 二进制暂沿用上游名称 `etlp`（对应 Releases 中的 `etlp-*` 压缩包）：

```bash
./etlp                                                 # 启动本地服务（默认 127.0.0.1:58000）
./etlp trakt-auth                                      # 通过 Device Code 完成 Trakt 授权
./etlp bgm-mark-played --subject-id <id> --ep <ep>     # 手动标记 Bangumi 指定剧集已看
```

- 配置与数据目录：macOS / Linux 为 `~/.config/kiseki` 与 `~/.local/share/kiseki`，Windows 为 `%APPDATA%\kiseki` 与 `%LOCALAPPDATA%\kiseki`；日志位于 `log/kiseki.log`。
- 完整配置参考（`path_map`、`subject_map`、排障文档）：[Wiki](https://github.com/PiliPili-Squad/Kiseki/wiki)
- 源码构建：根目录 `cargo build --release` 构建 CLI（需 Rust `1.89+`）；桌面端在 `etlp-gui/` 目录下构建（需 Node.js 与 Tauri v2 环境）。

</details>

## 致谢

- [PiliPili-Team/etlp](https://github.com/PiliPili-Team/etlp) — Kiseki 的前身与上游项目。
- [@kjtsune/embyToLocalPlayer](https://github.com/kjtsune/embyToLocalPlayer) — 本项目的灵感来源与浏览器通信协议基础。

## 开源协议

[GNU General Public License v3.0](LICENSE)（`GPL-3.0-or-later`）。
