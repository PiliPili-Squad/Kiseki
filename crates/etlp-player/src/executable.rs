//! Resolve a user-provided player path to an actually runnable executable.
//!
//! On macOS a player is usually distributed as a `.app` bundle — a *directory*,
//! not a binary. Spawning the directory fails with `Permission denied`
//! (`os error 13`), which is what a user sees after pointing the player path at,
//! say, `/Applications/IINA.app`. This module unwraps such a bundle to the
//! executable inside it. On Windows and Linux players are plain binaries, so the
//! input is returned unchanged.

use std::path::Path;

/// Validate a media path before passing it to any external player CLI.
///
/// Rejects empty strings and leading-`-` arguments so a crafted path cannot be
/// parsed as a player option flag.
pub fn validate_media_path(path: &str) -> std::io::Result<()> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "refusing empty media_path",
        ));
    }
    if trimmed.starts_with('-') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "refusing media_path starting with '-'",
        ));
    }
    Ok(())
}

/// Map a player path to the binary that should actually be spawned.
///
/// For a macOS `.app` bundle this returns the executable inside
/// `Contents/MacOS`:
/// - IINA → `iina-cli`, the command-line front-end etlp drives (it accepts mpv
///   options via `--mpv-` flags); the bundle's GUI binary is **not** equivalent.
/// - otherwise → `Contents/MacOS/<bundle name>` when present (this is the usual
///   `CFBundleExecutable`, e.g. `VLC.app` → `VLC`), falling back to the sole
///   file in `Contents/MacOS`, then to the bundle-name guess so any resulting
///   error still names a concrete path.
///
/// Non-bundle paths — plain binaries, Windows `.exe` — are returned unchanged.
#[must_use]
pub fn resolve_player_executable(path: &str) -> String {
    // Only macOS app bundles need unwrapping; everywhere else the path is the
    // binary already. Gating on the target OS keeps a stray `foo.app` name on
    // Linux/Windows from being rewritten into a non-existent bundle path.
    let trimmed = path.trim_end_matches('/');
    if !cfg!(target_os = "macos") || !ends_with_app(trimmed) {
        return path.to_owned();
    }

    let bundle = Path::new(trimmed);
    let macos = bundle.join("Contents/MacOS");

    // IINA ships a dedicated CLI that takes mpv options as `--mpv-…` flags.
    if trimmed.to_lowercase().contains("iina") {
        let cli = macos.join("iina-cli");
        if cli.is_file() {
            return cli.to_string_lossy().into_owned();
        }
    }

    // Generic bundle: Contents/MacOS/<AppName> matches CFBundleExecutable for
    // the common players (VLC, mpv, …).
    let stem = bundle.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let guess = macos.join(stem);
    if guess.is_file() {
        return guess.to_string_lossy().into_owned();
    }

    // Otherwise fall back to the only file in Contents/MacOS, when unambiguous.
    if let Ok(entries) = std::fs::read_dir(&macos) {
        let files: Vec<_> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file())
            .collect();
        if let [only] = files.as_slice() {
            return only.to_string_lossy().into_owned();
        }
    }

    // Nothing resolved; return the best guess so the spawn error names a real
    // candidate rather than the directory itself.
    guess.to_string_lossy().into_owned()
}

/// Best-effort answer to "would spawning this player path plausibly work?".
///
/// Used by the HTTP play entry points to reject an obviously missing player
/// before answering `200`, so the media-server page can show the reason
/// instead of claiming the playback was handed off. It never executes the
/// player: an existing file, a macOS bundle directory, or a name resolved on
/// `PATH` counts as launchable, and anything the check cannot settle is
/// treated as [`LaunchPreview::Uncertain`] so a false negative can never block
/// a playback that would otherwise have worked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchPreview {
    /// The executable (or bundle) exists and can be spawned.
    Launchable,
    /// The configured executable does not exist and no `PATH` entry provides it.
    Missing,
    /// Availability could not be determined (e.g. no usable `PATH`).
    Uncertain,
}

/// Probe whether `path` plausibly launches, without running anything.
#[must_use]
pub fn preview_player_launch(path: &str) -> LaunchPreview {
    preview_launch_with_path(path.trim(), std::env::var_os("PATH"))
}

/// Testable core of [`preview_player_launch`]: `path_env` is the `PATH` value
/// used for bare-name lookups.
fn preview_launch_with_path(
    path: &str,
    path_env: Option<std::ffi::OsString>,
) -> LaunchPreview {
    if path.is_empty() {
        return LaunchPreview::Missing;
    }

    let resolved = resolve_player_executable(path);
    let resolved = resolved.trim();
    if resolved.is_empty() {
        return LaunchPreview::Missing;
    }

    #[cfg(windows)]
    let pathext = pathext_entries();
    #[cfg(not(windows))]
    let pathext: [String; 0] = [];

    let candidate = Path::new(resolved);
    if program_exists(candidate, &pathext) {
        return LaunchPreview::Launchable;
    }

    // A macOS `.app` bundle is a directory the OS launches for us; an
    // unresolved inner executable must not be reported as missing.
    if cfg!(target_os = "macos")
        && (candidate.is_dir() || Path::new(path).is_dir())
    {
        return LaunchPreview::Launchable;
    }

    if resolved.contains('/')
        || resolved.contains('\\')
        || candidate.is_absolute()
    {
        return LaunchPreview::Missing;
    }

    // Windows CreateProcess searches the caller's executable directory and the
    // current directory before PATH. A portable build commonly ships
    // `mpv.exe` beside `Kiseki.exe`, so a bare `mpv` must find it there.
    #[cfg(windows)]
    {
        if let Ok(exe) = std::env::current_exe()
            && let Some(dir) = exe.parent()
            && program_exists(&dir.join(resolved), &pathext)
        {
            return LaunchPreview::Launchable;
        }
        if let Ok(cwd) = std::env::current_dir()
            && program_exists(&cwd.join(resolved), &pathext)
        {
            return LaunchPreview::Launchable;
        }
    }

    // Bare name: search `PATH`. Without a usable `PATH` value the platform's
    // own lookup rules may still find the player, so stay permissive.
    let Some(path_env) = path_env.filter(|v| !v.is_empty()) else {
        return LaunchPreview::Uncertain;
    };
    if in_path(&path_env, resolved, &pathext) {
        LaunchPreview::Launchable
    } else {
        LaunchPreview::Missing
    }
}

/// Whether `path` names an existing program file, also probing pre-parsed
/// Windows `PATHEXT` extensions when `path` does not already carry one (so
/// dotted names like `mpv.net` still resolve `mpv.net.exe`).
fn program_exists(path: &Path, pathext: &[String]) -> bool {
    if path.is_file() {
        return true;
    }
    #[cfg(windows)]
    {
        if !has_pathext_extension(path, pathext) {
            return pathext.iter().any(|ext| {
                let mut candidate = path.as_os_str().to_owned();
                candidate.push(ext);
                Path::new(&candidate).is_file()
            });
        }
    }
    #[cfg(not(windows))]
    let _ = pathext;
    false
}

/// Configured Windows `PATHEXT` entries (trimmed, non-empty). Parsed once per
/// launch preview so scanning a long `PATH` never repeats `env::var` lookups.
#[cfg(windows)]
fn pathext_entries() -> Vec<String> {
    let pathext = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_owned());
    pathext
        .split(';')
        .map(str::trim)
        .filter(|ext| !ext.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Whether `path` already ends with one of the configured `PATHEXT` suffixes.
#[cfg(windows)]
fn has_pathext_extension(path: &Path, pathext: &[String]) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    pathext.iter().any(|candidate| {
        candidate.trim_start_matches('.').eq_ignore_ascii_case(ext)
    })
}

/// Whether a bare program name resolves to an existing file in `path_env`.
fn in_path(path_env: &std::ffi::OsStr, name: &str, pathext: &[String]) -> bool {
    std::env::split_paths(path_env)
        .filter(|dir| !dir.as_os_str().is_empty())
        .any(|dir| program_exists(&dir.join(name), pathext))
}

/// Case-insensitive check for a `.app` suffix.
fn ends_with_app(path: &str) -> bool {
    path.to_lowercase().ends_with(".app")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_bundle_paths_are_unchanged() {
        assert_eq!(
            resolve_player_executable("/opt/homebrew/bin/mpv"),
            "/opt/homebrew/bin/mpv"
        );
        assert_eq!(
            resolve_player_executable(
                r"C:\Program Files\PotPlayer\PotPlayerMini64.exe"
            ),
            r"C:\Program Files\PotPlayer\PotPlayerMini64.exe"
        );
    }

    #[test]
    fn ends_with_app_is_case_insensitive() {
        assert!(ends_with_app("/Applications/IINA.app"));
        assert!(ends_with_app("/Applications/IINA.APP"));
        assert!(!ends_with_app("/usr/bin/mpv"));
        assert!(!ends_with_app(".app/x"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn missing_bundle_falls_back_to_named_guess() {
        // A bundle that does not exist still resolves to a concrete candidate
        // path inside Contents/MacOS rather than the directory itself.
        let out = resolve_player_executable("/no/such/IINA.app");
        assert!(
            out.ends_with("/Contents/MacOS/iina-cli")
                || out.ends_with("/Contents/MacOS/IINA")
        );
        assert_ne!(out, "/no/such/IINA.app");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn app_suffix_untouched_off_macos() {
        // Off macOS a `.app` path is not a bundle and must pass through as-is.
        assert_eq!(resolve_player_executable("/x/IINA.app"), "/x/IINA.app");
    }

    #[test]
    fn preview_missing_absolute_path_is_missing() {
        let missing = if cfg!(windows) {
            r"C:\no\such\dir\mpv.exe"
        } else {
            "/no/such/dir/mpv"
        };
        assert_eq!(
            preview_launch_with_path(missing, Some("/usr/bin:/bin".into())),
            LaunchPreview::Missing
        );
        assert_eq!(
            preview_launch_with_path("", Some("/usr/bin:/bin".into())),
            LaunchPreview::Missing
        );
        assert_eq!(
            preview_launch_with_path("   ", None),
            LaunchPreview::Missing
        );
    }

    #[test]
    fn preview_existing_file_is_launchable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let exe = dir.path().join("mpv-player");
        std::fs::write(&exe, b"").expect("write");
        assert_eq!(
            preview_launch_with_path(&exe.display().to_string(), None),
            LaunchPreview::Launchable
        );
    }

    #[test]
    fn preview_bare_name_uses_path_env() {
        let dir = tempfile::tempdir().expect("tempdir");
        #[cfg(windows)]
        let exe = dir.path().join("mpv.exe");
        #[cfg(not(windows))]
        let exe = dir.path().join("mpv");
        std::fs::write(&exe, b"").expect("write");

        assert_eq!(
            preview_launch_with_path(
                "mpv",
                Some(dir.path().as_os_str().to_owned())
            ),
            LaunchPreview::Launchable
        );
        assert_eq!(
            preview_launch_with_path(
                "mpv",
                Some(std::ffi::OsString::from("/definitely/not/here"))
            ),
            LaunchPreview::Missing
        );
    }

    #[cfg(windows)]
    #[test]
    fn preview_windows_dotted_name_uses_pathext() {
        let dir = tempfile::tempdir().expect("tempdir");
        let exe = dir.path().join("mpv.net.exe");
        std::fs::write(&exe, b"").expect("write");

        // Bare dotted name resolved via PATH.
        assert_eq!(
            preview_launch_with_path(
                "mpv.net",
                Some(dir.path().as_os_str().to_owned())
            ),
            LaunchPreview::Launchable
        );
        // Full path omitting `.exe` on a dotted filename.
        let without_ext = dir.path().join("mpv.net");
        assert_eq!(
            preview_launch_with_path(&without_ext.display().to_string(), None),
            LaunchPreview::Launchable
        );
        // Explicit `.exe` that does not exist stays missing.
        let missing = dir.path().join("mpv.net.missing.exe");
        assert_eq!(
            preview_launch_with_path(&missing.display().to_string(), None),
            LaunchPreview::Missing
        );
    }

    #[test]
    fn preview_without_usable_path_is_uncertain() {
        // Availability cannot be settled without a PATH value, so the request
        // must be allowed to reach the spawn stage.
        assert_eq!(
            preview_launch_with_path("mpv", None),
            LaunchPreview::Uncertain
        );
        assert_eq!(
            preview_launch_with_path("mpv", Some(std::ffi::OsString::new())),
            LaunchPreview::Uncertain
        );
    }

    #[test]
    fn validate_media_path_rejects_empty_and_leading_dash() {
        for bad in ["", "   ", "-v", "--script=/tmp/evil.lua", "  --opt=1"] {
            assert!(
                validate_media_path(bad).is_err(),
                "expected error for {bad:?}"
            );
        }
        for ok in [
            "http://example.com/a.mkv",
            "https://example.com/a.mp4",
            "/mnt/media/a.mkv",
            r"D:\Media\ep1.mkv",
            r"\\nas\media\ep1.mkv",
            "./-leading-dash.mkv",
        ] {
            assert!(validate_media_path(ok).is_ok(), "expected ok for {ok:?}");
        }
    }
}
