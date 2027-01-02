//! In-place TOML field patching using `toml_edit`.
//!
//! Reads the file, modifies only the requested key, and writes it back —
//! preserving all other keys, comments, and whitespace.

use std::path::Path;

fn write_config_str(path: &Path, content: &str) -> Result<(), String> {
    match etlp_config::write_config_str(path, content) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            let tmp = std::env::temp_dir()
                .join(format!("etlp-config-{}.toml", std::process::id()));
            etlp_config::write_config_str(&tmp, content)
                .map_err(|e| format!("write temp config: {e}"))?;
            copy_elevated_and_cleanup(&tmp, path)
        }
        Err(e) => Err(format!("write config: {e}")),
    }
}

/// The destination an elevated copy must write to for `path`.
///
/// Elevation happens in a separate process, so it cannot see the in-process
/// symlink resolution done by the normal writer: the real target has to be
/// resolved here and handed over explicitly. Falling back to the link itself
/// would make the elevated `Copy-Item` replace the symlink with a regular
/// file, so a link that cannot be resolved is reported instead.
pub(crate) fn elevated_target(
    path: &Path,
) -> Result<std::path::PathBuf, String> {
    if !is_symlink(path) {
        return Ok(path.to_path_buf());
    }
    let target = etlp_config::resolve_atomic_write_target(path);
    if target == path || is_symlink(&target) {
        return Err(format!(
            "cannot preserve symlink {} during an elevated write",
            path.display()
        ));
    }
    Ok(target)
}

pub(crate) fn copy_elevated_and_cleanup(
    tmp: &Path,
    path: &Path,
) -> Result<(), String> {
    let target = match elevated_target(path) {
        Ok(target) => target,
        Err(e) => {
            let _ = std::fs::remove_file(tmp);
            return Err(e);
        }
    };
    let result = crate::elevated_fs::copy_file(tmp, &target);
    let _ = std::fs::remove_file(tmp);
    result.map_err(|e| format!("write config with elevation: {e}"))
}

fn is_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

/// Create the `{file}.{pid}.{seq}.tmp` sidecar next to `path`, exclusively.
///
/// A leftover temp file from a crashed run — or a recycled PID that reuses a
/// sequence number — makes `create_new` fail with `AlreadyExists`. That must
/// not fail the whole save, so the sequence advances and the attempt repeats.
/// `next_seq` supplies the sequence numbers so the retry is testable.
fn create_tmp_file<F>(
    path: &Path,
    mut next_seq: F,
) -> std::io::Result<(std::fs::File, std::path::PathBuf)>
where
    F: FnMut() -> u64,
{
    /// Collisions skipped before giving up. The realistic case needs one; the
    /// cap only stops a runaway loop on a hostile directory.
    const TMP_RETRIES: u32 = 8;

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    // Keep config backups owner-only (0600) on Unix, matching
    // `etlp_config::write_config_str` (`tempfile::NamedTempFile`).
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }

    let mut attempt = 0u32;
    loop {
        let mut tmp_name = path
            .file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_default();
        tmp_name.push(format!(".{}.{}.tmp", std::process::id(), next_seq()));
        let tmp = path.with_file_name(tmp_name);
        match opts.open(&tmp) {
            Ok(file) => return Ok((file, tmp)),
            Err(e)
                if e.kind() == std::io::ErrorKind::AlreadyExists
                    && attempt < TMP_RETRIES =>
            {
                attempt += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

pub(crate) fn write_file_bytes_atomic(
    path: &Path,
    bytes: &[u8],
) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    // Replace the file a symlink points at so the link itself survives.
    let path = etlp_config::resolve_atomic_write_target_checked(path)?;
    let path = &path;

    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }

    let (mut file, tmp) =
        create_tmp_file(path, || TMP_SEQ.fetch_add(1, Ordering::Relaxed))?;

    if let Err(e) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    drop(file);

    if let Err(e) = std::fs::rename(&tmp, path.as_path()) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

fn write_config_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    match write_file_bytes_atomic(path, bytes) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            let tmp = std::env::temp_dir()
                .join(format!("etlp-config-{}.toml", std::process::id()));
            write_file_bytes_atomic(&tmp, bytes)
                .map_err(|e| format!("write temp config: {e}"))?;
            copy_elevated_and_cleanup(&tmp, path)
        }
        Err(e) => Err(format!("write config: {e}")),
    }
}

/// Restore a previously captured raw config snapshot verbatim (preserving exact
/// encoding, comments, whitespace, and empty strings).
pub fn restore_raw_bytes(path: &Path, raw: &[u8]) -> Result<(), String> {
    write_config_bytes(path, raw)
}

/// Patch one or more fields in a TOML config file in a single atomic write
/// without touching any other keys, comments, or whitespace.
pub fn patch_fields(
    path: &Path,
    patches: &[(&str, &str, &serde_json::Value)],
) -> Result<(), String> {
    if path.exists() {
        // Refuse to edit a file the app itself cannot parse: a hand-edited
        // typo elsewhere must be surfaced, never silently rewritten.
        etlp_config::Config::load_file(path)
            .map_err(|e| format!("parse config: {e}"))?;
    }
    patch_fields_unchecked(path, patches)
}

/// Patch fields after the caller has already validated the config file with
/// `etlp_config::Config::load_file`.
///
/// Skips the redundant full `Config` re-parse that [`patch_fields`] performs,
/// so a save path that already loaded the config parses it only once per side
/// of the write.
pub fn patch_fields_prevalidated(
    path: &Path,
    patches: &[(&str, &str, &serde_json::Value)],
) -> Result<(), String> {
    patch_fields_unchecked(path, patches)
}

fn patch_fields_unchecked(
    path: &Path,
    patches: &[(&str, &str, &serde_json::Value)],
) -> Result<(), String> {
    let content = if path.exists() {
        std::fs::read_to_string(path)
            .map_err(|e| format!("read config: {e}"))?
    } else {
        String::new()
    };

    let mut doc = content
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| format!("parse toml: {e}"))?;

    for (section, key, value) in patches {
        // Ensure the section table exists.
        if !doc.contains_key(section) {
            let mut tbl = toml_edit::Table::new();
            tbl.set_implicit(true);
            doc.insert(section, toml_edit::Item::Table(tbl));
        }

        let tbl = doc[section]
            .as_table_mut()
            .ok_or_else(|| format!("[{section}] is not a table"))?;

        match json_to_toml_item(value) {
            Ok(Some(item)) => set_value_preserving_decor(tbl, key, item)?,
            Ok(None) => {
                tbl.remove(key);
            }
            Err(e) => return Err(e),
        }
    }

    // Write with platform-appropriate encoding (UTF-8 BOM on Windows) so the
    // file renders correctly in native editors; creates parent dirs as needed.
    write_config_str(path, &doc.to_string())
}

/// Patch a single field in a TOML config file without touching any other keys.
///
/// * `path`    – path to the `.toml` file (created if absent)
/// * `section` – top-level table name, e.g. `"emby"` or `"dev"`
/// * `key`     – key within that table
/// * `value`   – new value as a `serde_json::Value`; `Null` removes the key
pub fn patch_field(
    path: &Path,
    section: &str,
    key: &str,
    value: &serde_json::Value,
) -> Result<(), String> {
    patch_fields(path, &[(section, key, value)])
}

/// Set `key` to `item` while preserving any existing formatting.
///
/// `toml_edit::Table::insert` replaces the whole entry, discarding the key's
/// leading comment and the value's inline trailing comment. To keep a
/// hand-edited file intact we instead overwrite only the leaf value when the
/// key already exists, copying the previous value's decoration (whitespace and
/// inline comments) onto the new one. The key node itself is untouched, so its
/// own leading comment survives. Brand-new keys are appended normally.
fn set_value_preserving_decor(
    tbl: &mut toml_edit::Table,
    key: &str,
    item: toml_edit::Item,
) -> Result<(), String> {
    let Some(existing) = tbl.get_mut(key) else {
        tbl.insert(key, item);
        return Ok(());
    };

    let new_value = item
        .into_value()
        .map_err(|_| format!("value for `{key}` is not a scalar or array"))?;

    if let Some(old_value) = existing.as_value_mut() {
        let mut new_value = new_value;
        // Carry over the original spacing and inline comment.
        *new_value.decor_mut() = old_value.decor().clone();
        *old_value = new_value;
    } else {
        // The previous entry was a table / array-of-tables, not a leaf value;
        // there is no inline decoration to preserve, so replace it outright.
        *existing = toml_edit::Item::Value(new_value);
    }
    Ok(())
}

fn json_to_toml_item(
    v: &serde_json::Value,
) -> Result<Option<toml_edit::Item>, String> {
    match v {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::Bool(b) => Ok(Some(toml_edit::value(*b))),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(Some(toml_edit::value(i)))
            } else if let Some(f) = n.as_f64() {
                Ok(Some(toml_edit::value(f)))
            } else {
                Err(format!("unrepresentable number: {n}"))
            }
        }
        serde_json::Value::String(s) => Ok(Some(toml_edit::value(s.as_str()))),
        serde_json::Value::Array(arr) => {
            let mut a = toml_edit::Array::new();
            for item in arr {
                match item {
                    serde_json::Value::String(s) => a.push(s.as_str()),
                    serde_json::Value::Number(n) => {
                        if let Some(i) = n.as_i64() {
                            a.push(i);
                        } else if let Some(f) = n.as_f64() {
                            a.push(f);
                        }
                    }
                    serde_json::Value::Bool(b) => a.push(*b),
                    _ => {
                        return Err(
                            "nested objects in arrays not supported".to_owned()
                        );
                    }
                }
            }
            Ok(Some(toml_edit::value(a)))
        }
        serde_json::Value::Object(_) => {
            Err("nested TOML objects not supported via patch_field".to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_creates_and_preserves() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.toml");

        // Create initial content.
        std::fs::write(&path, "[emby]\nplayer = \"mpv\"\n").expect("write");

        // Patch a bool field.
        patch_field(
            &path,
            "emby",
            "fullscreen",
            &serde_json::Value::Bool(true),
        )
        .expect("patch bool");
        let content = std::fs::read_to_string(&path).expect("read");
        assert!(content.contains("fullscreen = true"), "bool patch missing");
        assert!(content.contains("player = \"mpv\""), "existing key removed");

        // Patch an array field.
        patch_field(
            &path,
            "dev",
            "version_prefer",
            &serde_json::json!(["VCB", "ANi"]),
        )
        .expect("patch array");
        let content = std::fs::read_to_string(&path).expect("read");
        assert!(content.contains("version_prefer"), "array patch missing");

        // Remove a field with null.
        patch_field(&path, "emby", "fullscreen", &serde_json::Value::Null)
            .expect("patch null");
        let content = std::fs::read_to_string(&path).expect("read");
        assert!(!content.contains("fullscreen"), "null should remove key");
    }

    #[test]
    fn patch_preserves_comments_and_order() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.toml");

        let original = "\
# Top-of-file note kept by the user.
[emby]
# which player to launch
player = \"mpv\"  # trailing note
fullscreen = false

# A whole-section comment.
[dev]
log_level = \"info\"
";
        std::fs::write(&path, original).expect("write");

        // Update two existing values.
        patch_field(
            &path,
            "emby",
            "player",
            &serde_json::Value::String("iina".to_owned()),
        )
        .expect("patch player");
        patch_field(
            &path,
            "emby",
            "fullscreen",
            &serde_json::Value::Bool(true),
        )
        .expect("patch fullscreen");

        let content = std::fs::read_to_string(&path).expect("read");

        // Values changed.
        assert!(content.contains("player = \"iina\""));
        assert!(content.contains("fullscreen = true"));
        // Comments survived, both leading and inline.
        assert!(content.contains("# Top-of-file note kept by the user."));
        assert!(content.contains("# which player to launch"));
        assert!(content.contains("# trailing note"));
        assert!(content.contains("# A whole-section comment."));
        // Section order is unchanged: [emby] still precedes [dev].
        let emby_at = content.find("[emby]").expect("emby present");
        let dev_at = content.find("[dev]").expect("dev present");
        assert!(emby_at < dev_at, "section order changed");
    }

    #[test]
    fn patch_gui_onboarding_and_sync_history_fields() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.toml");
        std::fs::write(&path, "[gui]\nsilent_start = false\n").expect("write");

        patch_field(
            &path,
            "gui",
            "onboarding_completed",
            &serde_json::Value::Bool(true),
        )
        .expect("patch onboarding_completed");
        patch_field(
            &path,
            "gui",
            "persist_recent_syncs",
            &serde_json::Value::Bool(false),
        )
        .expect("patch persist_recent_syncs");
        patch_field(&path, "gui", "recent_sync_limit", &serde_json::json!(0))
            .expect("patch recent_sync_limit");

        let content = std::fs::read_to_string(&path).expect("read");
        assert!(content.contains("onboarding_completed = true"));
        assert!(content.contains("persist_recent_syncs = false"));
        assert!(content.contains("recent_sync_limit = 0"));
        assert!(
            content.contains("silent_start = false"),
            "unrelated [gui] keys must be preserved"
        );
    }

    #[test]
    fn patch_refuses_unparseable_config_and_preserves_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.toml");
        // Syntactically valid TOML but semantically invalid for `Config`.
        let broken = "[server]\nlisten_port = \"not-a-number\"\n";
        std::fs::write(&path, broken).expect("write broken config");

        let err = patch_field(
            &path,
            "dev",
            "log_level",
            &serde_json::Value::String("info".to_owned()),
        )
        .expect_err("unparseable config must be rejected");
        assert!(err.contains("parse config"), "unexpected error: {err}");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read config"),
            broken,
            "broken config must remain untouched"
        );
    }

    #[test]
    fn patch_creates_file_when_absent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("new.toml");
        patch_field(
            &path,
            "emby",
            "player",
            &serde_json::Value::String("iina".to_owned()),
        )
        .expect("patch on new file");
        let content = std::fs::read_to_string(&path).expect("read");
        assert!(
            content.contains("player = \"iina\""),
            "patch on new file failed"
        );
    }

    #[test]
    fn tmp_file_creation_retries_past_an_existing_name() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.toml");
        // Crash residue that happens to carry this process's PID and seq.
        let stale = dir
            .path()
            .join(format!("config.toml.{}.7.tmp", std::process::id()));
        std::fs::write(&stale, b"residue").expect("seed");

        let mut seqs = [7u64, 8u64].into_iter();
        let (file, tmp) =
            create_tmp_file(&path, || seqs.next().unwrap()).expect("retry");

        assert!(
            tmp.to_string_lossy().ends_with(".8.tmp"),
            "second candidate must be used: {}",
            tmp.display()
        );
        assert!(tmp.is_file());
        drop(file);
        assert_eq!(
            std::fs::read(&stale).expect("read stale"),
            b"residue",
            "the colliding temp file must be left alone"
        );
    }

    #[cfg(unix)]
    #[test]
    fn restore_raw_bytes_writes_through_a_symlink() {
        let dir = tempfile::tempdir().expect("tempdir");
        let real = dir.path().join("dotfiles").join("config.toml");
        std::fs::create_dir_all(real.parent().expect("parent")).expect("dirs");
        std::fs::write(&real, b"old").expect("seed");
        let link = dir.path().join("config.toml");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");

        let raw: &[u8] = b"[emby]\nplayer = \"mpv\"\n";
        restore_raw_bytes(&link, raw).expect("restore through link");

        assert!(
            std::fs::symlink_metadata(&link)
                .expect("meta")
                .file_type()
                .is_symlink(),
            "config.toml must stay a symlink"
        );
        assert_eq!(std::fs::read(&real).expect("read target"), raw);
    }

    #[test]
    fn restore_raw_bytes_replaces_atomically_and_preserves_bytes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.toml");
        std::fs::write(&path, b"new content").expect("seed");

        let raw: &[u8] = b"# comment\r\nkey = \"val\"\r\n\xff";
        restore_raw_bytes(&path, raw).expect("restore");

        assert_eq!(std::fs::read(&path).expect("read"), raw);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode =
                std::fs::metadata(&path).expect("meta").permissions().mode()
                    & 0o777;
            assert_eq!(mode, 0o600, "restored config must remain owner-only");
        }
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .expect("read_dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp file must be cleaned up");
    }
}
