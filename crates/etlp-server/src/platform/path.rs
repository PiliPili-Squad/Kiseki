//! Cross-platform path utilities: folder opening, media launch, and
//! Windows ↔ WSL path conversion.

use std::path::Path;
use std::process::Command;

use tracing::{info, warn};

/// Open `path` in the platform's default file manager.
///
/// - macOS: `open`
/// - Windows: `explorer`
/// - Linux/WSL: `xdg-open`
pub fn open_folder(path: &str) -> std::io::Result<()> {
    info!("open_folder: {path:?}");
    #[cfg(test)]
    {
        let _ = path;
        Ok(())
    }
    #[cfg(not(test))]
    {
        #[cfg(target_os = "macos")]
        {
            Command::new("open").arg(path).spawn()?;
        }
        #[cfg(target_os = "windows")]
        {
            let normalized = normalize_windows_path(path);
            Command::new("explorer").arg(normalized).spawn()?;
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Command::new("xdg-open").arg(path).spawn()?;
        }
        Ok(())
    }
}

/// Launch `file_path` with the given player binary (or shell-open it).
///
/// Falls back to shell-open if `player_path` is empty.
pub fn open_media_file(
    file_path: &str,
    player_path: &str,
) -> std::io::Result<()> {
    info!(
        "open_media_file: {:?} player={player_path:?}",
        redact_url_token(file_path)
    );
    #[cfg(test)]
    {
        let _ = (file_path, player_path);
        Ok(())
    }
    #[cfg(not(test))]
    {
        if player_path.is_empty() {
            return open_folder(file_path);
        }
        Command::new(player_path).arg(file_path).spawn()?;
        Ok(())
    }
}

/// Replace every `token=` query parameter value in an HTTP URI or URL for
/// logging, preserving path segments, non-`token` parameters, and fragments.
pub(crate) fn redact_uri_token(value: &str) -> String {
    let Some((before_q, rest)) = value.split_once('?') else {
        return value.to_owned();
    };
    let (query, fragment) = match rest.split_once('#') {
        Some((q, frag)) => (q, Some(frag)),
        None => (rest, None),
    };
    let mut changed = false;
    let mut out = String::with_capacity(value.len());
    out.push_str(before_q);
    out.push('?');
    for (idx, pair) in query.split('&').enumerate() {
        if idx > 0 {
            out.push('&');
        }
        if let Some((key, _val)) = pair.split_once('=')
            && key.eq_ignore_ascii_case("token")
        {
            out.push_str(key);
            out.push_str("=_redacted_");
            changed = true;
        } else {
            out.push_str(pair);
        }
    }
    if let Some(frag) = fragment {
        out.push('#');
        out.push_str(frag);
    }
    if changed { out } else { value.to_owned() }
}

/// Replace every `token=` query parameter value in a remote URL for logging.
/// Local paths are returned unchanged.
fn redact_url_token(value: &str) -> String {
    let is_http = value
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
        || value
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"));
    if !is_http {
        return value.to_owned();
    }
    redact_uri_token(value)
}

/// Open `url` in the platform's default web browser.
///
/// Used to surface OAuth authorization pages (Trakt) and the bgm.tv token
/// regeneration page when a sync token is missing or expired. Failures are
/// returned to the caller, which typically just logs them — opening a browser
/// is best-effort.
pub fn open_url(url: &str) -> std::io::Result<()> {
    info!("open_url: {url:?}");
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(url).spawn()?;
    }
    #[cfg(target_os = "windows")]
    {
        // `explorer <url>` hands the URL to the default browser. `cmd /C start`
        // would also work but spawns an extra shell.
        Command::new("explorer").arg(url).spawn()?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Command::new("xdg-open").arg(url).spawn()?;
    }
    Ok(())
}

/// Convert a WSL path (`/mnt/c/…`) to its Windows equivalent (`C:\…`).
///
/// Returns the original string unchanged if it does not start with `/mnt/`.
#[must_use]
pub fn wsl_to_windows(path: &str) -> String {
    let Some(rest) = path.strip_prefix("/mnt/") else {
        return path.to_owned();
    };
    let mut chars = rest.chars();
    let Some(drive) = chars.next() else {
        return path.to_owned();
    };
    let tail = chars.as_str().replace('/', "\\");
    format!("{}:{}", drive.to_ascii_uppercase(), tail)
}

/// Convert a Windows path (`C:\…`) to its WSL equivalent (`/mnt/c/…`).
///
/// Returns the original string unchanged if it does not look like a Windows
/// drive-letter path.
#[must_use]
pub fn windows_to_wsl(path: &str) -> String {
    if path.len() >= 2
        && path.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && path.get(1..2) == Some(":")
    {
        let drive = path.chars().next().unwrap_or('c').to_ascii_lowercase();
        let tail = path.get(2..).unwrap_or("").replace('\\', "/");
        format!("/mnt/{drive}{tail}")
    } else {
        path.to_owned()
    }
}

#[cfg(any(target_os = "windows", test))]
fn normalize_windows_path(path: &str) -> String {
    path.replace('/', "\\")
}

/// Log a warning if the path does not exist.
pub fn warn_if_not_exists(path: &str) {
    if !Path::new(path).exists() {
        warn!("path does not exist: {path:?}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wsl_to_windows_converts_mnt_paths() {
        assert_eq!(wsl_to_windows("/mnt/c/Users/foo"), "C:\\Users\\foo");
        assert_eq!(
            wsl_to_windows("/mnt/d/media/film.mkv"),
            "D:\\media\\film.mkv"
        );
    }

    #[test]
    fn wsl_to_windows_leaves_non_mnt_unchanged() {
        assert_eq!(wsl_to_windows("/home/user/file"), "/home/user/file");
        assert_eq!(wsl_to_windows("/mnt/"), "/mnt/");
    }

    #[test]
    fn windows_to_wsl_converts_drive_paths() {
        assert_eq!(windows_to_wsl("C:\\Users\\foo"), "/mnt/c/Users/foo");
        assert_eq!(windows_to_wsl("D:\\media"), "/mnt/d/media");
    }

    #[test]
    fn windows_to_wsl_leaves_unix_unchanged() {
        assert_eq!(windows_to_wsl("/home/user"), "/home/user");
        assert_eq!(windows_to_wsl("relative/path"), "relative/path");
    }

    #[test]
    fn redact_url_token_masks_only_remote_query() {
        assert_eq!(
            redact_url_token(
                "http://nas:58000/send_media_file?file_path=x&token=secret"
            ),
            "http://nas:58000/send_media_file?file_path=x&token=_redacted_"
        );
        assert_eq!(
            redact_url_token("D:\\media\\token=keep.mkv"),
            "D:\\media\\token=keep.mkv"
        );
        // Earlier `token=` substrings in path or another param name must not
        // prevent masking the real `token` query parameter.
        assert_eq!(
            redact_url_token(
                "http://nas:58000/token=dir/send_media_file?foo_token=keep&token=secret#frag"
            ),
            "http://nas:58000/token=dir/send_media_file?foo_token=keep&token=_redacted_#frag"
        );
        // Multiple token query params are all redacted.
        assert_eq!(
            redact_url_token(
                "https://nas:58000/send_media_file?token=s1&file_path=a.mkv&Token=s2"
            ),
            "https://nas:58000/send_media_file?token=_redacted_&file_path=a.mkv&Token=_redacted_"
        );
        // Uppercase schemes are also redacted.
        assert_eq!(
            redact_url_token(
                "HTTP://nas:58000/send_media_file?file_path=x&token=secret"
            ),
            "HTTP://nas:58000/send_media_file?file_path=x&token=_redacted_"
        );
        // Relative request URIs (as seen by TraceLayer) are also redacted.
        assert_eq!(
            redact_uri_token(
                "/send_media_file?file_path=%2Fmedia%2Fa.mkv&token=secret"
            ),
            "/send_media_file?file_path=%2Fmedia%2Fa.mkv&token=_redacted_"
        );
    }

    #[test]
    fn normalize_windows_path_replaces_forward_slashes() {
        assert_eq!(normalize_windows_path("E:/movie/dir"), "E:\\movie\\dir");
        assert_eq!(normalize_windows_path("//nas/media"), "\\\\nas\\media");
        assert_eq!(
            normalize_windows_path("E:\\already\\win"),
            "E:\\already\\win"
        );
    }
}
