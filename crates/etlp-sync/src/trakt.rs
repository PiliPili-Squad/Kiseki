//! Trakt.tv API client and watch-history sync.
//!
//! Authentication uses the **OAuth 2.0 Device Flow**:
//! 1. Call [`TraktApi::request_device_code`] to get a `user_code` and
//!    `verification_url` to display to the user.
//! 2. Call [`TraktApi::poll_device_token`] to poll until the user approves.
//! 3. The resulting [`TraktToken`] is saved to disk and reloaded on future
//!    runs; [`TraktApi::ensure_auth`] handles load + refresh automatically.

use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tracing::{debug, info, warn};

use crate::error::{Result, SyncError};

/// Log label for this provider's HTTP send/retry/response lines.
const DOMAIN: &str = "trakt";

// ── OAuth token ───────────────────────────────────────────────────────────────

/// A persisted Trakt OAuth token (both access and refresh).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraktToken {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: u64,
    pub refresh_token: String,
    /// Unix timestamp (seconds) when the token was issued.
    pub created_at: u64,
    /// Effective Trakt `Client ID` that minted this token. Empty for legacy
    /// token files written before client-id binding was introduced.
    #[serde(default)]
    pub client_id: String,
}

/// Locally determinable Trakt connection state.
///
/// Only information that can be checked without the network is used: whether a
/// token file exists and parses, whether the stored `client_id` binding is
/// compatible, whether the access token is still valid, and whether a refresh
/// token is present. A revoked refresh token cannot be detected locally, so an
/// expired-but-refreshable token is reported as [`Self::RefreshPending`] rather
/// than [`Self::ReauthRequired`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TraktConnectionState {
    /// No token file, or never authorized.
    NotConnected,
    /// Token parses, is bound to the effective Client ID, access token valid.
    Connected,
    /// Access token expired but a non-empty refresh token exists.
    RefreshPending,
    /// Token unreadable/corrupt, bound to another Client ID, or unrefreshable.
    ReauthRequired,
}

impl TraktConnectionState {
    /// Stable machine-readable label for DTOs and tests.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotConnected => "not_connected",
            Self::Connected => "connected",
            Self::RefreshPending => "refresh_pending",
            Self::ReauthRequired => "reauth_required",
        }
    }

    /// Whether the provider is usable (possibly after a refresh).
    #[must_use]
    pub fn is_connected(self) -> bool {
        matches!(self, Self::Connected | Self::RefreshPending)
    }
}

impl TraktToken {
    /// Whether this token may be used with `effective_client_id`: an empty
    /// stored binding is a legacy token and stays compatible.
    #[must_use]
    pub fn binding_matches(&self, effective_client_id: &str) -> bool {
        let bound = self.client_id.trim();
        bound.is_empty() || bound == effective_client_id.trim()
    }

    /// Whether a non-empty refresh token is available.
    #[must_use]
    pub fn has_refresh_token(&self) -> bool {
        !self.refresh_token.trim().is_empty()
    }

    /// Classify this parsed token for `effective_client_id`, without network.
    #[must_use]
    pub fn connection_state(
        &self,
        effective_client_id: &str,
    ) -> TraktConnectionState {
        if self.access_token.trim().is_empty()
            || !self.binding_matches(effective_client_id)
            || !self.has_refresh_token()
        {
            return TraktConnectionState::ReauthRequired;
        }
        if self.is_valid() {
            TraktConnectionState::Connected
        } else {
            TraktConnectionState::RefreshPending
        }
    }

    /// Refresh this many seconds before the real expiry, so a sync started just
    /// before the deadline still completes on the current token.
    ///
    /// Must stay well below a token's lifetime. Trakt cut access tokens from 90
    /// days to 24 hours in 2025; the old 7-day margin then exceeded the whole
    /// 24h lifetime, so `is_valid` was always false and every playback forced a
    /// refresh ("token expired, attempting refresh" on a token that had just
    /// been refreshed and saved).
    const EXPIRY_MARGIN_SECS: u64 = 300;

    /// Returns `true` while the access token is still usable (i.e. not yet
    /// within the small pre-expiry refresh buffer).
    #[must_use]
    pub fn is_valid(&self) -> bool {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        self.created_at + self.expires_in > now + Self::EXPIRY_MARGIN_SECS
    }
}

// ── Device-flow response shapes ───────────────────────────────────────────────

/// Response from `POST /oauth/device/code`.
#[derive(Debug, Deserialize)]
pub struct DeviceCodeResponse {
    pub device_code: String,
    pub user_code: String,
    pub verification_url: String,
    pub expires_in: u64,
    /// Minimum polling interval in seconds.
    pub interval: u64,
}

/// The authenticated Trakt account, resolved from `GET /users/settings`.
///
/// Used to display the connected username without asking the user to type
/// their own Trakt login name into the configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TraktUserProfile {
    /// Trakt login name (`user.username`).
    pub username: String,
    /// URL slug (`user.ids.slug`) when Trakt returns one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
}

// ── Sync history payloads ─────────────────────────────────────────────────────

/// The kind of item to add to Trakt history.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TraktItemKind {
    Movie,
    Episode,
}

/// Provider IDs for a single Trakt item.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TraktIds {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trakt: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imdb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tmdb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tvdb: Option<u64>,
}

/// Canonical Trakt identifiers returned by ID lookup (`trakt` numeric ID and
/// optional URL `slug`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TraktResolvedIds {
    pub trakt: u64,
    pub slug: Option<String>,
}

/// Locates an episode within a show by season and episode number.
///
/// Paired with the show's [`TraktIds`] this is the match Trakt resolves most
/// reliably — far more so than an episode's own external ids, which media
/// servers often omit or populate with the series-level id (yielding a 404).
#[derive(Debug, Clone, Copy, Serialize)]
pub struct TraktEpisode {
    pub season: u32,
    pub number: u32,
}

/// One item to add to watch history or scrobble.
#[derive(Debug, Clone)]
pub struct TraktHistoryItem {
    pub kind: TraktItemKind,
    /// Provider ids. When `episode` is `Some`, these address the **show**;
    /// otherwise they address the item itself (movie or episode).
    pub ids: TraktIds,
    /// When `Some` (episodes only), `ids` are the show's and the episode is
    /// addressed by season/number. When `None`, `ids` address the item directly.
    pub episode: Option<TraktEpisode>,
    /// Optional RFC-3339 timestamp; if `None` the current time is used.
    pub watched_at: Option<String>,
}

/// Playback action reported to Trakt's scrobble endpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrobbleAction {
    /// `POST /scrobble/pause` — save the playback position without ever marking
    /// the item watched, regardless of progress.
    Pause,
    /// `POST /scrobble/stop` — report the final progress to Trakt's scrobble
    /// endpoint. etlp sends completed items to history instead, and uses this
    /// action for in-progress items so Trakt can save the resume position.
    Stop,
}

/// Authenticated user's watch history for a show, indexed by episode-level
/// provider IDs and (season, episode_number) pairs.
#[derive(Debug, Clone, Default)]
pub struct TraktShowHistory {
    /// Episode TVDB IDs present in the user's history for this show.
    pub tvdb_ids: std::collections::HashSet<u64>,
    /// Episode TMDB IDs present in the user's history for this show.
    pub tmdb_ids: std::collections::HashSet<u64>,
    /// Episode IMDb IDs present in the user's history for this show.
    pub imdb_ids: std::collections::HashSet<String>,
    /// (season, episode_number) tuples present in the user's history for this
    /// show.
    pub season_episodes: std::collections::HashSet<(u32, u32)>,
}

impl TraktShowHistory {
    /// Returns `true` when the given episode is recorded as watched on Trakt.
    ///
    /// Prioritizes matching by episode-level provider IDs (TVDB, TMDB, IMDb)
    /// to prevent season/number mismatches (e.g. anime split into seasons on
    /// the media server but continuous on Trakt). Falls back to
    /// (season, number) when provider IDs are unavailable.
    #[must_use]
    pub fn is_watched(
        &self,
        provider_ids: &std::collections::BTreeMap<String, String>,
        season: Option<u32>,
        number: Option<u32>,
    ) -> bool {
        let get_id = |name: &str| -> Option<&String> {
            provider_ids
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v)
                .filter(|v| !v.trim().is_empty())
        };

        if let Some(tvdb) = get_id("tvdb").and_then(|v| v.parse::<u64>().ok())
            && self.tvdb_ids.contains(&tvdb)
        {
            return true;
        }

        if let Some(tmdb) = get_id("tmdb").and_then(|v| v.parse::<u64>().ok())
            && self.tmdb_ids.contains(&tmdb)
        {
            return true;
        }

        if let Some(imdb) = get_id("imdb")
            && self.imdb_ids.contains(imdb)
        {
            return true;
        }

        if let (Some(s), Some(n)) = (season, number)
            && self.season_episodes.contains(&(s, n))
        {
            return true;
        }

        false
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/// Build the Trakt OAuth authorization URL the user opens to grant access.
///
/// Free function (no client instance needed) so the GUI can construct the URL
/// straight from the configured `client_id` and `redirect_uri`. After approval
/// Trakt redirects to `redirect_uri` with a `?code` that `/trakt_auth` exchanges
/// for a token.
#[must_use]
pub fn trakt_authorize_url(client_id: &str, redirect_uri: &str) -> String {
    format!(
        "{}?response_type=code&client_id={}&redirect_uri={}",
        TraktApi::AUTHORIZE_URL,
        percent_encode(client_id),
        percent_encode(redirect_uri),
    )
}

/// Generated RFC 7636 PKCE (`S256`) material paired with a single-use CSRF `state`.
#[derive(Clone, PartialEq, Eq)]
pub struct PkcePair {
    /// High-entropy secret verifier kept only in local memory (43 URL-safe chars).
    pub code_verifier: String,
    /// `BASE64URL_NOPAD(SHA256(code_verifier))` sent to `/oauth/authorize`.
    pub code_challenge: String,
    /// Single-use random CSRF `state` token (32 URL-safe chars).
    pub state: String,
}

impl std::fmt::Debug for PkcePair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PkcePair")
            .field("code_verifier", &"[REDACTED]")
            .field("code_challenge", &"[REDACTED]")
            .field("state", &"[REDACTED]")
            .finish()
    }
}

/// Compute the RFC 7636 `S256` PKCE code challenge:
/// `BASE64URL_NOPAD(SHA256(code_verifier))`.
#[must_use]
pub fn pkce_s256_challenge(code_verifier: &str) -> String {
    use base64::Engine as _;
    use sha2::Digest as _;

    let digest = sha2::Sha256::digest(code_verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
}

/// Generate a cryptographically random RFC 7636 PKCE (`S256`) pair and CSRF `state`.
pub fn generate_pkce_pair() -> Result<PkcePair> {
    use base64::Engine as _;

    let mut verifier_bytes = [0u8; 32];
    getrandom::fill(&mut verifier_bytes)
        .map_err(|e| SyncError::Io(std::io::Error::other(e.to_string())))?;
    let code_verifier =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(verifier_bytes);

    let mut state_bytes = [0u8; 24];
    getrandom::fill(&mut state_bytes)
        .map_err(|e| SyncError::Io(std::io::Error::other(e.to_string())))?;
    let state =
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(state_bytes);

    let code_challenge = pkce_s256_challenge(&code_verifier);
    Ok(PkcePair {
        code_verifier,
        code_challenge,
        state,
    })
}

/// Build the Trakt OAuth 2.0 Authorization Code + PKCE (`S256`) URL.
#[must_use]
pub fn trakt_pkce_authorize_url(
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
) -> String {
    format!(
        "{}?response_type=code&client_id={}&redirect_uri={}&state={}&code_challenge={}&code_challenge_method=S256",
        TraktApi::AUTHORIZE_URL,
        percent_encode(client_id),
        percent_encode(redirect_uri),
        percent_encode(state),
        percent_encode(code_challenge),
    )
}

/// Percent-encode `s` for use in a URL query value (RFC 3986 unreserved set).
///
/// Dependency-free and panic-free; used to assemble the OAuth authorize URL.
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

// ── API client ────────────────────────────────────────────────────────────────

/// In-process serialization for token refresh/ensure_auth. Multiple
/// `TraktApi` instances (one per sync settlement) may share the same token
/// file, so the lock must be process-global rather than per instance.
static TOKEN_LOCK: LazyLock<Arc<tokio::sync::Mutex<()>>> =
    LazyLock::new(|| Arc::new(tokio::sync::Mutex::new(())));

fn process_token_lock() -> Arc<tokio::sync::Mutex<()>> {
    Arc::clone(&TOKEN_LOCK)
}

/// Best-effort cross-process lock backed by a `.lock` file beside the token.
/// Held for the lifetime of the guard so the OS releases it on drop.
struct TokenFileLock {
    _file: std::fs::File,
}

impl TokenFileLock {
    fn try_acquire(token_path: &Path) -> Option<Self> {
        let mut lock_os = token_path.as_os_str().to_os_string();
        lock_os.push(".lock");
        let lock_path = PathBuf::from(lock_os);
        let file = match std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&lock_path)
        {
            Ok(file) => file,
            Err(e) => {
                debug!(
                    path = %lock_path.display(),
                    error = %e,
                    "trakt: token lock file unavailable"
                );
                return None;
            }
        };
        if let Err(e) = file.lock() {
            debug!(
                path = %lock_path.display(),
                error = %e,
                "trakt: token lock unavailable"
            );
            return None;
        }
        Some(Self { _file: file })
    }
}

struct TokenLockGuard {
    _process: tokio::sync::OwnedMutexGuard<()>,
    _file: Option<TokenFileLock>,
}

async fn acquire_token_lock(token_path: &Path) -> TokenLockGuard {
    let process = process_token_lock().lock_owned().await;
    // "It's ok to block on a dedicated blocking thread pool": the cross-process
    // `flock` may wait on another process, which must never stall an async
    // worker thread (and with it the whole sync task).
    let path = token_path.to_path_buf();
    let file =
        tokio::task::spawn_blocking(move || TokenFileLock::try_acquire(&path))
            .await
            .ok()
            .flatten();
    TokenLockGuard {
        _process: process,
        _file: file,
    }
}

/// Read the `client_id` bound to a persisted token file.
///
/// Returns `None` when the file is missing, unreadable, malformed, or was
/// written by an older build without the binding field.
#[must_use]
pub fn token_client_id_at(path: &Path) -> Option<String> {
    let data = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&data).ok()?;
    value
        .get("client_id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

/// Resolve `path` to the real file an atomic replace must target, following a
/// chain of symbolic links, so a symlinked token file keeps being a link.
///
/// Relative link targets resolve against the link's own directory; a dangling
/// link resolves to the (missing) path it points at; a plain file or an
/// unreadable link resolves to `path` itself.
fn resolve_token_write_target(path: &Path) -> PathBuf {
    const MAX_HOPS: usize = 32;
    let mut current = path.to_path_buf();
    for _ in 0..MAX_HOPS {
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let Ok(link) = std::fs::read_link(&current) else {
                    break;
                };
                current = if link.is_absolute() {
                    link
                } else {
                    current
                        .parent()
                        .filter(|p| !p.as_os_str().is_empty())
                        .unwrap_or_else(|| Path::new("."))
                        .join(link)
                };
            }
            _ => break,
        }
    }
    current
}

/// Atomically write a token payload to `path` using a temp file in the same
/// directory followed by a flushed rename. A symlinked `path` receives the new
/// bytes at its link target; the link itself stays a link.
fn write_token_file_atomic(path: &Path, token: &TraktToken) -> Result<()> {
    use std::io::Write as _;
    let json = serde_json::to_string_pretty(token)?;
    let target = resolve_token_write_target(path);
    if std::fs::symlink_metadata(&target)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(SyncError::Io(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "cannot preserve cyclic or unreadable symlink {}",
                path.display()
            ),
        )));
    }
    let dir = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    std::fs::create_dir_all(&dir)?;
    // `NamedTempFile` creates the temp file owner-only (0600 on Unix), so a
    // token is never world-readable even for a moment.
    let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
    tmp.write_all(json.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(&target).map_err(|e| SyncError::Io(e.error))?;
    Ok(())
}

/// Classify the persisted token at `path` against `effective_client_id`
/// using only local data (no network request).
///
/// Returns [`TraktConnectionState::NotConnected`] when no token file exists,
/// [`TraktConnectionState::ReauthRequired`] when it exists but cannot be read
/// or parsed, and otherwise the [`TraktToken::connection_state`] of the parsed
/// token.
#[must_use]
pub fn token_connection_state_at(
    path: &Path,
    effective_client_id: &str,
) -> TraktConnectionState {
    let data = match std::fs::read_to_string(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return TraktConnectionState::NotConnected;
        }
        Err(_) => return TraktConnectionState::ReauthRequired,
    };
    match serde_json::from_str::<TraktToken>(&data) {
        Ok(token) => token.connection_state(effective_client_id),
        Err(_) => TraktConnectionState::ReauthRequired,
    }
}

/// Bind a legacy persisted token (written before `client_id` binding existed)
/// to `client_id` atomically under the shared token lock.
///
/// Returns `Ok(true)` when the binding was written, and `Ok(false)` when the
/// file is missing, malformed, or already carries a non-empty binding.
///
/// # Errors
/// Returns an IO error when the file exists but cannot be read or rewritten.
pub async fn bind_token_client_id(
    path: &Path,
    client_id: &str,
) -> Result<bool> {
    let client_id = client_id.trim();
    if client_id.is_empty() {
        return Ok(false);
    }
    let _guard = acquire_token_lock(path).await;
    let data = match std::fs::read_to_string(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    let mut token: TraktToken = match serde_json::from_str(&data) {
        Ok(token) => token,
        Err(_) => return Ok(false),
    };
    if !token.client_id.trim().is_empty() {
        return Ok(false);
    }
    token.client_id = client_id.to_owned();
    write_token_file_atomic(path, &token)?;
    Ok(true)
}

/// Remove the persisted Trakt token file only if its `access_token` still
/// matches `access_token`, while holding the shared token lock.
///
/// Returns `Ok(true)` when a matching token was removed. Used by the GUI
/// device-auth cancellation guard so a superseded session cannot delete a
/// newer session's token.
///
/// # Errors
/// Returns an IO error when the file exists but cannot be removed.
pub async fn remove_token_if_matches(
    path: &Path,
    access_token: &str,
) -> Result<bool> {
    let _guard = acquire_token_lock(path).await;
    let data = match std::fs::read_to_string(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(false);
        }
        Err(e) => return Err(e.into()),
    };
    let value: serde_json::Value = match serde_json::from_str(&data) {
        Ok(value) => value,
        Err(_) => return Ok(false),
    };
    if value
        .get("access_token")
        .and_then(serde_json::Value::as_str)
        != Some(access_token)
    {
        return Ok(false);
    }
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

/// Remove the persisted Trakt token file while holding the same token lock used
/// by refresh/ensure_auth, so an in-flight refresh cannot write a stale token
/// back after credentials were invalidated. Treats an absent file as success.
///
/// # Errors
/// Returns an IO error when the file exists but cannot be removed.
pub async fn remove_token_file(path: &Path) -> Result<bool> {
    let _guard = acquire_token_lock(path).await;
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

/// Trakt.tv REST API client.
///
/// Constructed with a `base_url` so unit tests can point it at a mock server
/// without real network access.
pub struct TraktApi {
    client_id: String,
    client_secret: String,
    user_id: String,
    base_url: String,
    auth_base_url: String,
    token_path: PathBuf,
    http: reqwest::Client,
    token: Option<TraktToken>,
}

/// Compute the progressive polling sleep duration (in seconds) for the Trakt
/// device-code flow.
///
/// Returns `0` when `base_interval_secs == 0` so unit tests stay instantaneous.
/// Otherwise the delay never drops below the server-supplied interval and backs
/// off after 60s and 180s.
fn device_poll_sleep_secs(base_interval_secs: u64, elapsed_secs: u64) -> u64 {
    if base_interval_secs == 0 {
        0
    } else if elapsed_secs < 60 {
        base_interval_secs
    } else if elapsed_secs < 180 {
        base_interval_secs.max(10)
    } else {
        base_interval_secs.max(15)
    }
}

impl TraktApi {
    /// The official Trakt.tv REST API base URL (data & sync endpoints).
    pub const DEFAULT_BASE_URL: &'static str = "https://api.trakt.tv";

    /// The official Trakt.tv OAuth host base URL (auth & token endpoints).
    pub const DEFAULT_AUTH_BASE_URL: &'static str = "https://auth.trakt.tv";

    /// Base URL of the OAuth authorization page the user opens in a browser.
    pub const AUTHORIZE_URL: &'static str =
        "https://auth.trakt.tv/oauth/authorize";

    /// Fallback base URL for the device activation page when the API response
    /// omits `verification_url`.
    pub const DEFAULT_ACTIVATE_URL: &'static str =
        "https://auth.trakt.tv/activate";

    /// Canonical filename for the persisted OAuth token.
    pub const TOKEN_FILE_NAME: &'static str = "trakt_token.json";

    /// `redirect_uri` used for the legacy refresh-token grant (out-of-band).
    const REFRESH_REDIRECT_URI: &'static str = "urn:ietf:wg:oauth:2.0:oob";

    /// Create a new client.
    ///
    /// `base_url` is normally [`Self::DEFAULT_BASE_URL`], in which case OAuth
    /// endpoints automatically target [`Self::DEFAULT_AUTH_BASE_URL`]. When a
    /// custom mock server URI is passed in tests, `auth_base_url` follows
    /// `base_url` unless overridden via [`Self::with_auth_base_url`].
    pub fn new(
        client_id: impl Into<String>,
        client_secret: impl Into<String>,
        user_id: impl Into<String>,
        token_path: impl AsRef<Path>,
        base_url: impl Into<String>,
        proxy: crate::SyncProxy,
    ) -> Result<Self> {
        let http = crate::build_http_client(Duration::from_secs(30), &proxy)
            .map_err(SyncError::Http)?;
        let base_url = base_url.into();
        let auth_base_url = if base_url == Self::DEFAULT_BASE_URL {
            Self::DEFAULT_AUTH_BASE_URL.to_owned()
        } else {
            base_url.clone()
        };
        Ok(Self {
            client_id: client_id.into(),
            client_secret: client_secret.into(),
            user_id: user_id.into(),
            base_url,
            auth_base_url,
            token_path: token_path.as_ref().to_path_buf(),
            http,
            token: None,
        })
    }

    /// Override the OAuth host base URL independently from `base_url` (used in
    /// unit tests to verify strict host separation between auth and API calls).
    #[must_use]
    pub fn with_auth_base_url(
        mut self,
        auth_base_url: impl Into<String>,
    ) -> Self {
        self.auth_base_url = auth_base_url.into();
        self
    }

    fn url(&self, path: &str) -> String {
        format!("{}/{}", self.base_url.trim_end_matches('/'), path)
    }

    fn auth_url(&self, path: &str) -> String {
        format!("{}/{}", self.auth_base_url.trim_end_matches('/'), path)
    }

    /// Legacy configured Trakt username (`[trakt].user_name`).
    ///
    /// Watch-history lookups always address the authenticated account through
    /// `users/me/...`, so this value is never interpolated into an API path any
    /// more. It is retained for diagnostics and backwards-compatible
    /// construction, and may legitimately be empty.
    #[must_use]
    pub fn legacy_user_id(&self) -> &str {
        &self.user_id
    }

    fn trimmed_client_secret(&self) -> Option<&str> {
        let trimmed = self.client_secret.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }

    /// Build the Trakt OAuth authorization URL the user must open to grant
    /// access. After approval Trakt redirects to `redirect_uri` with a `?code`
    /// that the `/trakt_auth` callback exchanges for a token.
    ///
    /// Always points at the public `auth.trakt.tv` host (not `base_url`, which
    /// may be a test mock) because the user opens it in a real browser.
    #[must_use]
    pub fn authorize_url(&self, redirect_uri: &str) -> String {
        trakt_authorize_url(&self.client_id, redirect_uri)
    }

    /// Build the standard Trakt request headers (no auth).
    fn base_headers(&self) -> reqwest::header::HeaderMap {
        use reqwest::header::{ACCEPT, HeaderMap, HeaderValue};
        let mut map = HeaderMap::new();
        let _ =
            map.insert(ACCEPT, HeaderValue::from_static("application/json"));
        if let Ok(v) = HeaderValue::from_str(&self.client_id) {
            let _ = map.insert("trakt-api-key", v);
        }
        let _ = map.insert("trakt-api-version", HeaderValue::from_static("2"));
        map
    }

    /// Add `Authorization: Bearer …` on top of the base headers.
    fn auth_headers(&self) -> reqwest::header::HeaderMap {
        use reqwest::header::{AUTHORIZATION, HeaderValue};
        let mut map = self.base_headers();
        if let Some(tok) = &self.token {
            let val = format!("Bearer {}", tok.access_token);
            if let Ok(v) = HeaderValue::from_str(&val) {
                let _ = map.insert(AUTHORIZATION, v);
            }
        }
        map
    }

    // ── Token persistence ─────────────────────────────────────────────────────

    /// Persist `token` to the configured JSON file atomically.
    ///
    /// Writes go to a temporary file in the same directory first, are flushed
    /// to disk, and are then renamed over the destination. A concurrent reader
    /// (another sync process or a crash mid-write) therefore never observes a
    /// truncated or partially written token JSON.
    ///
    /// Callers must hold the token lock, or call [`TraktApi::save_token`] which
    /// acquires it automatically.
    fn write_token_locked(&self, token: &TraktToken) -> Result<()> {
        let mut bound = token.clone();
        bound.client_id = self.client_id.clone();
        write_token_file_atomic(&self.token_path, &bound)
    }

    /// Persist `token` atomically under the shared token lock and bind it to
    /// this API's effective `Client ID`.
    ///
    /// # Errors
    /// Returns an IO or serialization error when the token cannot be written.
    pub async fn save_token(&self, token: &TraktToken) -> Result<()> {
        let _guard = acquire_token_lock(&self.token_path).await;
        self.write_token_locked(token)
    }

    /// Whether `token` was minted for this API's effective `Client ID`.
    fn token_binding_matches(&self, token: &TraktToken) -> bool {
        token.client_id.is_empty() || token.client_id == self.client_id
    }

    /// Load a previously saved token from disk.
    ///
    /// Returns `Ok(true)` when a token was found and loaded, `Ok(false)` when
    /// no file exists yet.
    pub fn load_token(&mut self) -> Result<bool> {
        match std::fs::read_to_string(&self.token_path) {
            Ok(data) => {
                let tok: TraktToken = serde_json::from_str(&data)?;
                if !self.token_binding_matches(&tok) {
                    self.token = None;
                    return Ok(false);
                }
                self.token = Some(tok);
                Ok(true)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    fn read_disk_token(&self) -> Option<TraktToken> {
        let data = std::fs::read_to_string(&self.token_path).ok()?;
        let tok: TraktToken = serde_json::from_str(&data).ok()?;
        self.token_binding_matches(&tok).then_some(tok)
    }

    /// Adopt a refreshed token another caller already persisted while this
    /// caller was waiting for the refresh lock.
    ///
    /// Returns `true` when the in-memory token was replaced by a valid token
    /// from disk. When `require_different` is set, a disk token identical to
    /// the in-memory one is ignored so an explicit `refresh_token` call still
    /// performs a real refresh.
    fn adopt_valid_disk_token(&mut self, require_different: bool) -> bool {
        let Some(disk) = self.read_disk_token() else {
            return false;
        };
        if !disk.is_valid() {
            return false;
        }
        let memory = self.token.as_ref();
        let differs = match memory {
            Some(m) => {
                m.access_token != disk.access_token
                    || m.refresh_token != disk.refresh_token
            }
            None => true,
        };
        if !differs && require_different {
            return false;
        }
        // Never replace a newer still-valid in-memory token with an older
        // on-disk one.
        if let Some(m) = memory
            && m.is_valid()
            && m.created_at > disk.created_at
        {
            return false;
        }
        self.token = Some(disk);
        true
    }

    // ── OAuth Device Flow ─────────────────────────────────────────────────────

    /// Step 1 of the Device Flow: request a device code.
    ///
    /// Display `response.user_code` and `response.verification_url` to the
    /// user so they can authorize the app in a browser.
    pub async fn request_device_code(&self) -> Result<DeviceCodeResponse> {
        let body = serde_json::json!({ "client_id": self.client_id });
        let resp = self
            .http
            .post(self.auth_url("oauth/device/code"))
            .headers(self.base_headers())
            .json(&body)
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            return Err(SyncError::Api { status, body });
        }
        Ok(resp.json::<DeviceCodeResponse>().await?)
    }

    /// Step 2 of the Device Flow: poll until the user approves or the code
    /// expires.
    ///
    /// `interval_secs` is the minimum polling interval supplied by
    /// [`DeviceCodeResponse::interval`].  Pass `0` in tests to avoid sleeping.
    ///
    /// The returned token is **not** written to disk: callers that need the
    /// token to survive a restart must call [`TraktApi::save_token`] after
    /// their own cancellation/superseding checks, so a cancelled login can
    /// never leave a persisted token behind.
    pub async fn poll_device_token(
        &mut self,
        device_code: &str,
        interval_secs: u64,
        expires_in: u64,
    ) -> Result<TraktToken> {
        let deadline = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
            .saturating_add(expires_in);

        let mut payload = serde_json::Map::new();
        payload.insert("code".into(), serde_json::json!(device_code));
        payload.insert("client_id".into(), serde_json::json!(self.client_id));
        if let Some(secret) = self.trimmed_client_secret() {
            payload.insert("client_secret".into(), serde_json::json!(secret));
        }
        let body = serde_json::Value::Object(payload);

        let started_at = tokio::time::Instant::now();
        loop {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            if now >= deadline {
                return Err(SyncError::DeviceFlowTimeout);
            }

            let resp = self
                .http
                .post(self.auth_url("oauth/device/token"))
                .headers(self.base_headers())
                .json(&body)
                .send()
                .await?;

            match resp.status().as_u16() {
                200 => {
                    let tok: TraktToken = resp.json().await?;
                    self.token = Some(tok.clone());
                    return Ok(tok);
                }
                400 => {
                    // Trakt returns HTTP 400 with an empty body or
                    // `authorization_pending` / `slow_down` while awaiting
                    // approval; any other explicit OAuth `error` code (such as
                    // `invalid_client`) is terminal and fails fast.
                    let text = resp.text().await.unwrap_or_default();
                    let terminal_error =
                        serde_json::from_str::<serde_json::Value>(&text)
                            .ok()
                            .and_then(|v| {
                                v.get("error")
                                    .and_then(serde_json::Value::as_str)
                                    .map(str::to_owned)
                            })
                            .is_some_and(|code| {
                                !matches!(
                                    code.as_str(),
                                    "authorization_pending" | "slow_down"
                                )
                            });
                    if terminal_error {
                        return Err(SyncError::Api {
                            status: 400,
                            body: text,
                        });
                    }
                    debug!("trakt: device flow pending: {}", text);
                    if interval_secs > 0 {
                        let elapsed_secs = started_at.elapsed().as_secs();
                        let now_after = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs();
                        let remaining = deadline.saturating_sub(now_after);
                        let sleep_secs =
                            device_poll_sleep_secs(interval_secs, elapsed_secs)
                                .min(remaining);
                        if sleep_secs > 0 {
                            tokio::time::sleep(Duration::from_secs(sleep_secs))
                                .await;
                        }
                    }
                }
                429 => {
                    // slow_down: back off an extra second
                    if interval_secs > 0 {
                        let elapsed_secs = started_at.elapsed().as_secs();
                        let now_after = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs();
                        let remaining = deadline.saturating_sub(now_after);
                        let sleep_secs =
                            device_poll_sleep_secs(interval_secs, elapsed_secs)
                                .saturating_add(1)
                                .min(remaining);
                        if sleep_secs > 0 {
                            tokio::time::sleep(Duration::from_secs(sleep_secs))
                                .await;
                        }
                    }
                }
                status => {
                    let body = resp.text().await.unwrap_or_default();
                    return Err(SyncError::Api { status, body });
                }
            }
        }
    }

    // ── OAuth Authorization Code Flow ─────────────────────────────────────────

    async fn post_oauth_token_exchange(
        &mut self,
        body: &serde_json::Value,
    ) -> Result<TraktToken> {
        // Never routed through `send_logged`: this payload may carry a
        // `client_secret` or PKCE `code_verifier`.
        let resp = self
            .http
            .post(self.auth_url("oauth/token"))
            .headers(self.base_headers())
            .json(body)
            .send()
            .await?;
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            return Err(SyncError::Api { status, body });
        }
        let token: TraktToken = resp.json().await?;
        self.save_token(&token).await?;
        self.token = Some(token.clone());
        info!("trakt: authorization code exchanged for token");
        Ok(token)
    }

    /// Exchange an Authorization Code for an access token and persist it.
    ///
    /// `redirect_uri` must match the URI registered with Trakt and used when
    /// initiating the Authorization Code flow (e.g. the `/trakt_auth` callback
    /// URL). Saves the resulting token to disk and stores it in `self.token`.
    pub async fn exchange_code(
        &mut self,
        code: &str,
        redirect_uri: &str,
    ) -> Result<TraktToken> {
        let mut payload = serde_json::Map::new();
        payload.insert("code".into(), serde_json::json!(code));
        payload.insert("client_id".into(), serde_json::json!(self.client_id));
        if let Some(secret) = self.trimmed_client_secret() {
            payload.insert("client_secret".into(), serde_json::json!(secret));
        }
        payload.insert("redirect_uri".into(), serde_json::json!(redirect_uri));
        payload.insert(
            "grant_type".into(),
            serde_json::json!("authorization_code"),
        );
        let body = serde_json::Value::Object(payload);
        self.post_oauth_token_exchange(&body).await
    }

    /// Exchange an Authorization Code using RFC 7636 PKCE (`code_verifier`)
    /// and persist the returned token.
    ///
    /// Omits `client_secret` when empty so public/desktop PKCE-only Trakt apps
    /// can authorize without a client secret.
    pub async fn exchange_code_with_pkce(
        &mut self,
        code: &str,
        redirect_uri: &str,
        code_verifier: &str,
    ) -> Result<TraktToken> {
        let mut payload = serde_json::Map::new();
        payload.insert("code".into(), serde_json::json!(code));
        payload.insert("client_id".into(), serde_json::json!(self.client_id));
        if let Some(secret) = self.trimmed_client_secret() {
            payload.insert("client_secret".into(), serde_json::json!(secret));
        }
        payload.insert("redirect_uri".into(), serde_json::json!(redirect_uri));
        payload.insert(
            "grant_type".into(),
            serde_json::json!("authorization_code"),
        );
        payload
            .insert("code_verifier".into(), serde_json::json!(code_verifier));
        let body = serde_json::Value::Object(payload);
        self.post_oauth_token_exchange(&body).await
    }

    /// Refresh the access token using the saved refresh token.
    ///
    /// Serialized across concurrent in-process tasks and, via a best-effort
    /// `.lock` file beside the token, across processes. Trakt rotates the
    /// refresh token on every exchange, so after acquiring the lock the
    /// on-disk token is re-read and a rotation performed by another caller is
    /// reused instead of replaying the stale refresh token.
    pub async fn refresh_token(&mut self) -> Result<()> {
        let _guard = acquire_token_lock(&self.token_path).await;
        if self.adopt_valid_disk_token(true) {
            return Ok(());
        }
        self.refresh_token_locked().await
    }

    async fn refresh_token_locked(&mut self) -> Result<()> {
        let refresh = self
            .token
            .as_ref()
            .and_then(|t| {
                if t.refresh_token.is_empty() {
                    None
                } else {
                    Some(t.refresh_token.clone())
                }
            })
            .ok_or(SyncError::InvalidRefreshToken)?;

        let mut payload = serde_json::Map::new();
        payload.insert("refresh_token".into(), serde_json::json!(refresh));
        payload.insert("client_id".into(), serde_json::json!(self.client_id));
        if let Some(secret) = self.trimmed_client_secret() {
            payload.insert("client_secret".into(), serde_json::json!(secret));
            payload.insert(
                "redirect_uri".into(),
                serde_json::json!(Self::REFRESH_REDIRECT_URI),
            );
        }
        payload.insert("grant_type".into(), serde_json::json!("refresh_token"));
        let body = serde_json::Value::Object(payload);

        // Routed through the shared retry helper (not `send_logged`: this body
        // carries credentials and must never be logged), so a transient 504
        // from Trakt's edge does not abandon the refresh.
        let resp = crate::curl::send_retrying(
            DOMAIN,
            self.http
                .post(self.auth_url("oauth/token"))
                .headers(self.base_headers())
                .json(&body),
        )
        .await?;

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            return Err(SyncError::Api { status, body });
        }

        let tok: TraktToken = resp.json().await?;
        self.write_token_locked(&tok)?;
        self.token = Some(tok);
        Ok(())
    }

    /// Ensure a valid access token is loaded, refreshing if necessary.
    ///
    /// Returns `Ok(true)` if auth is ready.  Returns `Ok(false)` if the user
    /// must complete the Device Flow interactively.
    pub async fn ensure_auth(&mut self) -> Result<bool> {
        let _guard = acquire_token_lock(&self.token_path).await;
        if self.token.is_none() {
            let loaded = self.load_token()?;
            debug!(
                loaded,
                path = %self.token_path.display(),
                "trakt: load token from disk"
            );
        }
        // Another caller may have refreshed while this one waited for the
        // lock; prefer its still-valid on-disk token over a stale in-memory one.
        self.adopt_valid_disk_token(false);
        match &self.token {
            Some(tok) if tok.is_valid() => {
                debug!("trakt: token valid");
                Ok(true)
            }
            Some(_) => {
                // Expired; try to refresh.
                debug!("trakt: token expired, attempting refresh");
                match self.refresh_token_locked().await {
                    Ok(()) => {
                        debug!("trakt: token refreshed");
                        Ok(true)
                    }
                    Err(e) => {
                        warn!("trakt: refresh failed: {e}");
                        // Surface the failure (timeout / 5xx / rejected refresh
                        // token) instead of masquerading as "no token", so the
                        // sync layer can report an actionable failure. Trakt
                        // returns HTTP 400 {"error":"invalid_grant"} for
                        // expired/revoked refresh tokens; classify it as an
                        // auth failure instead of a generic request error.
                        let e = match e {
                            SyncError::Api { status: 400, body }
                                if body.contains("invalid_grant") =>
                            {
                                SyncError::InvalidRefreshToken
                            }
                            other => other,
                        };
                        Err(e)
                    }
                }
            }
            None => {
                debug!("trakt: no token available, interactive auth required");
                Ok(false)
            }
        }
    }

    // ── History & lookup ──────────────────────────────────────────────────────

    /// Add one or more movies/episodes to the user's watch history.
    ///
    /// Returns the raw JSON response from `POST /sync/history`.
    pub async fn add_to_history(
        &self,
        items: &[TraktHistoryItem],
    ) -> Result<serde_json::Value> {
        let mut movies: Vec<serde_json::Value> = Vec::new();
        let mut episodes: Vec<serde_json::Value> = Vec::new();
        let mut shows: Vec<serde_json::Value> = Vec::new();

        for item in items {
            // Show + season/number locator: the reliable episode match. Sent
            // under "shows" with the season/episode hierarchy.
            if let (TraktItemKind::Episode, Some(ep)) =
                (item.kind, item.episode)
            {
                let mut ep_obj = serde_json::json!({ "number": ep.number });
                if let (Some(wa), Some(map)) =
                    (&item.watched_at, ep_obj.as_object_mut())
                {
                    let _ = map.insert(
                        "watched_at".to_owned(),
                        serde_json::Value::String(wa.clone()),
                    );
                }
                shows.push(serde_json::json!({
                    "ids": item.ids,
                    "seasons": [{
                        "number": ep.season,
                        "episodes": [ep_obj],
                    }],
                }));
                continue;
            }

            let mut obj = serde_json::json!({ "ids": item.ids });
            if let (Some(wa), Some(map)) =
                (&item.watched_at, obj.as_object_mut())
            {
                let _ = map.insert(
                    "watched_at".to_owned(),
                    serde_json::Value::String(wa.clone()),
                );
            }
            match item.kind {
                TraktItemKind::Movie => movies.push(obj),
                TraktItemKind::Episode => episodes.push(obj),
            }
        }

        debug!(
            movies = movies.len(),
            episodes = episodes.len(),
            shows = shows.len(),
            "trakt: POST /sync/history"
        );
        let payload = serde_json::json!({
            "movies":   movies,
            "episodes": episodes,
            "shows":    shows,
        });

        let resp = crate::curl::send_logged(
            DOMAIN,
            self.http
                .post(self.url("sync/history"))
                .headers(self.auth_headers())
                .json(&payload),
        )
        .await?;
        crate::curl::json_logged(DOMAIN, resp).await
    }

    /// Report playback for one movie/episode via the scrobble API.
    ///
    /// `progress` is the watched percentage (`0.0..=100.0`).
    /// [`ScrobbleAction::Stop`] reports final progress to Trakt;
    /// [`ScrobbleAction::Pause`] always leaves it in the in-progress /
    /// "currently watching" state so it surfaces under Up Next.
    ///
    /// A `409 Conflict` (an identical scrobble still in flight) is treated as a
    /// successful no-op rather than an error.
    pub async fn scrobble(
        &self,
        action: ScrobbleAction,
        item: &TraktHistoryItem,
        progress: f64,
    ) -> Result<serde_json::Value> {
        let path = match action {
            ScrobbleAction::Pause => "scrobble/pause",
            ScrobbleAction::Stop => "scrobble/stop",
        };
        let progress = progress.clamp(0.0, 100.0);
        // Show + season/number is Trakt's most reliable episode match; fall back
        // to the item's own ids for movies and id-only episodes.
        let payload = match (item.kind, item.episode) {
            (TraktItemKind::Episode, Some(ep)) => serde_json::json!({
                "show": { "ids": item.ids },
                "episode": { "season": ep.season, "number": ep.number },
                "progress": progress,
            }),

            (TraktItemKind::Movie, _) => serde_json::json!({
                "movie": { "ids": item.ids },
                "progress": progress,
            }),

            (TraktItemKind::Episode, None) => serde_json::json!({
                "episode": { "ids": item.ids },
                "progress": progress,
            }),
        };

        debug!(path, progress, "trakt: POST /{path}");
        let resp = crate::curl::send_logged(
            DOMAIN,
            self.http
                .post(self.url(path))
                .headers(self.auth_headers())
                .json(&payload),
        )
        .await?;
        let (status, body) = crate::curl::read_logged(DOMAIN, resp).await?;
        if status.as_u16() == 409 {
            debug!("trakt: scrobble conflict (already in flight), ignoring");
            return Ok(serde_json::json!({ "ignored": "conflict" }));
        }
        if !status.is_success() {
            return Err(SyncError::Api {
                status: status.as_u16(),
                body,
            });
        }
        serde_json::from_str(&body).map_err(SyncError::Json)
    }

    /// Fetch the authenticated account's profile via `GET /users/settings`.
    ///
    /// Returns the login name and URL slug of the account the current access
    /// token belongs to. Fails with
    /// [`SyncError::MissingField`] when the response carries no username so
    /// callers can fall back to a plain "connected" label.
    pub async fn get_user_settings(&self) -> Result<TraktUserProfile> {
        let resp = crate::curl::send_logged(
            DOMAIN,
            self.http
                .get(self.url("users/settings"))
                .headers(self.auth_headers()),
        )
        .await?;

        // `users/settings` returns the account's profile (name, slug, e-mail):
        // keep the body out of debug logs and only log the status line.
        let (status, body) =
            crate::curl::read_status_only(DOMAIN, resp).await?;
        if !status.is_success() {
            return Err(SyncError::Api {
                status: status.as_u16(),
                body,
            });
        }
        let value: serde_json::Value =
            serde_json::from_str(&body).map_err(SyncError::Json)?;
        let user = value.get("user");
        let username = user
            .and_then(|u| u.get("username"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(SyncError::MissingField {
                field: "user.username",
            })?
            .to_owned();
        let slug = user
            .and_then(|u| u.get("ids"))
            .and_then(|ids| ids.get("slug"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        Ok(TraktUserProfile { username, slug })
    }

    /// Query the authenticated user's watch history for a specific item.
    ///
    /// Always targets `users/me/history/{item_type}s/{trakt_id}` so the
    /// configured `[trakt].user_name` is neither required nor interpolated.
    ///
    /// `item_type` is `"movie"`, `"episode"`, `"show"`, or `"season"`.
    /// `trakt_id` is the numeric Trakt ID.
    pub async fn get_watch_history(
        &self,
        item_type: &str,
        trakt_id: u64,
    ) -> Result<Vec<serde_json::Value>> {
        let path = format!("users/me/history/{}s/{}", item_type, trakt_id);
        let resp = crate::curl::send_logged(
            DOMAIN,
            self.http.get(self.url(&path)).headers(self.auth_headers()),
        )
        .await?;

        let (status, body) = crate::curl::read_logged(DOMAIN, resp).await?;
        if status.as_u16() == 404 {
            return Ok(Vec::new());
        }
        if !status.is_success() {
            return Err(SyncError::Api {
                status: status.as_u16(),
                body,
            });
        }
        serde_json::from_str(&body).map_err(SyncError::Json)
    }

    /// Look up an item by an external provider ID.
    ///
    /// `provider` is one of `"imdb"`, `"tmdb"`, `"tvdb"`, `"trakt"`.
    /// `item_type` narrows to `"movie"`, `"show"`, or `"episode"` when `Some`.
    pub async fn id_lookup(
        &self,
        provider: &str,
        id: &str,
        item_type: Option<&str>,
    ) -> Result<Vec<serde_json::Value>> {
        let mut url = self.url(&format!("search/{}/{}", provider, id));
        if let Some(t) = item_type {
            // imdb does not support type filtering
            if provider != "imdb" {
                url = format!("{}?type={}", url, t);
            }
        }
        let resp = crate::curl::send_logged(
            DOMAIN,
            self.http.get(&url).headers(self.auth_headers()),
        )
        .await?;

        let (status, body) = crate::curl::read_logged(DOMAIN, resp).await?;
        if status.as_u16() == 404 {
            return Ok(Vec::new());
        }
        if !status.is_success() {
            return Err(SyncError::Api {
                status: status.as_u16(),
                body,
            });
        }
        serde_json::from_str(&body).map_err(SyncError::Json)
    }

    /// Resolve the numeric Trakt id for a movie/episode from its external
    /// provider ids, returning `None` when none of them resolve.
    ///
    /// Tries `tvdb` → `tmdb` → `imdb` in turn (tvdb matches episodes most
    /// reliably).
    pub async fn resolve_trakt_id(
        &self,
        kind: TraktItemKind,
        ids: &TraktIds,
    ) -> Option<u64> {
        let type_str = match kind {
            TraktItemKind::Movie => "movie",
            TraktItemKind::Episode => "episode",
        };
        self.resolve_id_for_type(type_str, ids).await
    }

    /// Resolve the numeric Trakt id for a **show** from its external provider
    /// ids, returning `None` when none of them resolve.
    ///
    /// Used to address the whole-show watched-progress query
    /// ([`Self::show_watched_episodes`]); episodes are then matched by season and
    /// number rather than per-episode ids the media server often omits.
    pub async fn resolve_show_trakt_id(&self, ids: &TraktIds) -> Option<u64> {
        self.resolve_show_target(ids).await.map(|r| r.trakt)
    }

    /// Resolve both the numeric Trakt id and web `slug` for a **show**.
    pub async fn resolve_show_target(
        &self,
        ids: &TraktIds,
    ) -> Option<TraktResolvedIds> {
        self.resolve_target_for_type("show", ids).await
    }

    /// Resolve both the numeric Trakt id and web `slug` for a **movie**.
    pub async fn resolve_movie_target(
        &self,
        ids: &TraktIds,
    ) -> Option<TraktResolvedIds> {
        self.resolve_target_for_type("movie", ids).await
    }

    /// Shared lookup: search `tvdb` → `tmdb` → `imdb` and return the first
    /// `{type}.ids.trakt` that resolves for the given Trakt item type.
    async fn resolve_id_for_type(
        &self,
        type_str: &str,
        ids: &TraktIds,
    ) -> Option<u64> {
        self.resolve_target_for_type(type_str, ids)
            .await
            .map(|r| r.trakt)
    }

    /// Shared lookup returning both `{type}.ids.trakt` and `{type}.ids.slug`.
    async fn resolve_target_for_type(
        &self,
        type_str: &str,
        ids: &TraktIds,
    ) -> Option<TraktResolvedIds> {
        if let Some(trakt) = ids.trakt {
            let slug = ids
                .slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            return Some(TraktResolvedIds { trakt, slug });
        }
        let lookups = [
            ("tvdb", ids.tvdb.map(|v| v.to_string())),
            ("tmdb", ids.tmdb.map(|v| v.to_string())),
            ("imdb", ids.imdb.clone()),
        ];
        for (provider, id) in lookups {
            let Some(id) = id else {
                continue;
            };
            let Ok(results) =
                self.id_lookup(provider, &id, Some(type_str)).await
            else {
                continue;
            };
            for r in &results {
                let Some(obj_ids) = r.get(type_str).and_then(|o| o.get("ids"))
                else {
                    continue;
                };
                if let Some(trakt) =
                    obj_ids.get("trakt").and_then(serde_json::Value::as_u64)
                {
                    let slug = obj_ids
                        .get("slug")
                        .and_then(serde_json::Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                    return Some(TraktResolvedIds { trakt, slug });
                }
            }
        }
        None
    }

    /// Fetch the authenticated user's watch history for a show.
    ///
    /// Calls `GET /sync/history/shows/{show_trakt_id}?limit=250` (one request for
    /// the whole show) and indexes watched episodes by both provider IDs and
    /// season/number. Returns an empty history on 404 (show unknown / not watched).
    pub async fn show_watch_history(
        &self,
        show_trakt_id: u64,
    ) -> Result<TraktShowHistory> {
        let path = format!("sync/history/shows/{show_trakt_id}");
        let resp = crate::curl::send_logged(
            DOMAIN,
            self.http
                .get(self.url(&path))
                .query(&[("limit", "250")])
                .headers(self.auth_headers()),
        )
        .await?;

        let (status, body) = crate::curl::read_logged(DOMAIN, resp).await?;
        if status.as_u16() == 404 {
            return Ok(TraktShowHistory::default());
        }
        if !status.is_success() {
            return Err(SyncError::Api {
                status: status.as_u16(),
                body,
            });
        }
        let json: serde_json::Value =
            serde_json::from_str(&body).map_err(SyncError::Json)?;

        let mut history = TraktShowHistory::default();
        let Some(items) = json.as_array() else {
            return Ok(history);
        };

        for item in items {
            let Some(ep) = item.get("episode") else {
                continue;
            };
            let season = ep.get("season").and_then(serde_json::Value::as_u64);
            let number = ep.get("number").and_then(serde_json::Value::as_u64);
            if let (Some(s), Some(n)) = (season, number)
                && let (Ok(s), Ok(n)) = (u32::try_from(s), u32::try_from(n))
            {
                history.season_episodes.insert((s, n));
            }
            if let Some(ids) = ep.get("ids") {
                if let Some(tvdb) =
                    ids.get("tvdb").and_then(serde_json::Value::as_u64)
                {
                    history.tvdb_ids.insert(tvdb);
                }
                if let Some(tmdb) =
                    ids.get("tmdb").and_then(serde_json::Value::as_u64)
                {
                    history.tmdb_ids.insert(tmdb);
                }
                if let Some(imdb) =
                    ids.get("imdb").and_then(serde_json::Value::as_str)
                {
                    let trimmed = imdb.trim();
                    if !trimmed.is_empty() {
                        history.imdb_ids.insert(trimmed.to_owned());
                    }
                }
            }
        }
        Ok(history)
    }

    /// Fetch the authenticated user's completed-episode progress for a show.
    ///
    /// Calls `GET /shows/{id}/progress/watched` (one request for the whole show)
    /// and returns every `(season, number)` the user has completed. An empty
    /// result means nothing watched, or the show is unknown to Trakt (`404`).
    pub async fn show_watched_episodes(
        &self,
        show_trakt_id: u64,
    ) -> Result<Vec<TraktEpisode>> {
        let path = format!("shows/{show_trakt_id}/progress/watched");
        let resp = crate::curl::send_logged(
            DOMAIN,
            self.http
                .get(self.url(&path))
                .query(&[("hidden", "false"), ("specials", "false")])
                .headers(self.auth_headers()),
        )
        .await?;

        let (status, body) = crate::curl::read_logged(DOMAIN, resp).await?;
        if status.as_u16() == 404 {
            return Ok(Vec::new());
        }
        if !status.is_success() {
            return Err(SyncError::Api {
                status: status.as_u16(),
                body,
            });
        }
        let json: serde_json::Value =
            serde_json::from_str(&body).map_err(SyncError::Json)?;

        let mut out: Vec<TraktEpisode> = Vec::new();
        let Some(seasons) = json.get("seasons").and_then(|v| v.as_array())
        else {
            return Ok(out);
        };
        for s in seasons {
            let Some(season) =
                s.get("number").and_then(serde_json::Value::as_u64)
            else {
                continue;
            };
            let Some(eps) = s.get("episodes").and_then(|v| v.as_array()) else {
                continue;
            };
            for e in eps {
                let completed = e
                    .get("completed")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                let Some(number) =
                    e.get("number").and_then(serde_json::Value::as_u64)
                else {
                    continue;
                };
                if let (true, Ok(season), Ok(number)) =
                    (completed, u32::try_from(season), u32::try_from(number))
                {
                    out.push(TraktEpisode { season, number });
                }
            }
        }
        Ok(out)
    }
}

// ── Sync orchestration ────────────────────────────────────────────────────────

/// Mark a list of episodes or movies as watched on Trakt.
///
/// Items already in the user's history are silently skipped.
/// Returns the number of items actually synced.
pub async fn sync_history(
    api: &TraktApi,
    items: Vec<TraktHistoryItem>,
) -> Result<usize> {
    if items.is_empty() {
        return Ok(0);
    }
    debug!(count = items.len(), "trakt: sync_history start");

    // Filter out items that already have a watch entry.
    let mut to_add: Vec<TraktHistoryItem> = Vec::new();
    for item in &items {
        if let Some(trakt_id) = item.ids.trakt {
            let kind_str = match item.kind {
                TraktItemKind::Movie => "movie",
                TraktItemKind::Episode => "episode",
            };
            let history = api.get_watch_history(kind_str, trakt_id).await?;
            if history.is_empty() {
                to_add.push(item.clone());
            } else {
                info!("trakt: already watched trakt_id={trakt_id}, skip");
            }
        } else {
            // No trakt_id to check; add unconditionally.
            to_add.push(item.clone());
        }
    }

    let count = to_add.len();
    if count > 0 {
        let result = api.add_to_history(&to_add).await?;
        info!("trakt: sync result: {result}");
    }
    Ok(count)
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::NamedTempFile;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn test_token() -> TraktToken {
        TraktToken {
            access_token: "acc123".into(),
            token_type: "Bearer".into(),
            expires_in: 7_776_000,
            refresh_token: "ref456".into(),
            created_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs(),
            client_id: String::new(),
        }
    }

    async fn make_api(server: &MockServer) -> TraktApi {
        let tmp = NamedTempFile::new().unwrap();
        TraktApi::new(
            "cid",
            "csec",
            "user1",
            tmp.path(),
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap()
    }

    // ── token connection state ───────────────────────────────────────────────

    #[test]
    fn connection_state_four_states() {
        let fresh = test_token();
        assert_eq!(
            fresh.connection_state("cid"),
            TraktConnectionState::Connected
        );

        let expired = TraktToken {
            created_at: 0,
            expires_in: 0,
            ..test_token()
        };
        assert_eq!(
            expired.connection_state("cid"),
            TraktConnectionState::RefreshPending
        );

        let no_refresh = TraktToken {
            refresh_token: String::new(),
            ..test_token()
        };
        assert_eq!(
            no_refresh.connection_state("cid"),
            TraktConnectionState::ReauthRequired
        );

        let other_binding = TraktToken {
            client_id: "other".into(),
            ..test_token()
        };
        assert_eq!(
            other_binding.connection_state("cid"),
            TraktConnectionState::ReauthRequired
        );
        // A legacy (unbound) token stays compatible with any effective ID.
        assert!(fresh.binding_matches("anything"));
        assert!(fresh.connection_state("anything").is_connected());
    }

    #[test]
    fn token_connection_state_at_reads_the_persisted_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("trakt_token.json");

        assert_eq!(
            token_connection_state_at(&path, "cid"),
            TraktConnectionState::NotConnected
        );

        write_token_file_atomic(&path, &test_token()).unwrap();
        assert_eq!(
            token_connection_state_at(&path, "cid"),
            TraktConnectionState::Connected
        );

        // Bound to another Client ID -> needs reauthorization.
        let mut bound = test_token();
        bound.client_id = "other".into();
        write_token_file_atomic(&path, &bound).unwrap();
        assert_eq!(
            token_connection_state_at(&path, "cid"),
            TraktConnectionState::ReauthRequired
        );

        std::fs::write(&path, b"not json").unwrap();
        assert_eq!(
            token_connection_state_at(&path, "cid"),
            TraktConnectionState::ReauthRequired
        );
    }

    #[cfg(unix)]
    #[test]
    fn token_write_preserves_symlink_and_stays_owner_only() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real_token.json");
        std::fs::write(&real, b"{}").unwrap();
        let link = dir.path().join("trakt_token.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        write_token_file_atomic(&link, &test_token()).unwrap();

        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "token file must stay a symlink"
        );
        let stored: TraktToken =
            serde_json::from_str(&std::fs::read_to_string(&real).unwrap())
                .unwrap();
        assert_eq!(stored.access_token, "acc123");
        let mode =
            std::fs::metadata(&real).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "token file must stay owner-only");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn token_lock_does_not_block_the_async_worker() {
        // The cross-process lock is taken on the blocking pool; acquiring it
        // from a single-threaded runtime must still complete (a blocking
        // `flock` on the worker thread would deadlock the test).
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("trakt_token.json");
        for _ in 0..3 {
            let guard = acquire_token_lock(&path).await;
            drop(guard);
        }
        assert!(dir.path().join("trakt_token.json.lock").exists());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn waiting_for_the_token_lock_does_not_stall_the_runtime() {
        // Another holder (as if a second process) keeps the `.lock` file
        // exclusively locked for ~400 ms. Acquiring it from a single-threaded
        // runtime must park on the blocking pool, so the timer task below still
        // fires while the acquisition is pending. A blocking `flock` on the
        // worker thread would starve the timer until the lock was released.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("trakt_token.json");
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let holder_path = path.clone();
        let holder = std::thread::spawn(move || {
            let guard = TokenFileLock::try_acquire(&holder_path);
            held_tx.send(guard.is_some()).unwrap();
            std::thread::sleep(Duration::from_millis(400));
            drop(guard);
        });
        assert!(held_rx.recv().unwrap(), "holder must take the lock");

        let ticker = tokio::spawn(async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            std::time::Instant::now()
        });
        let guard = acquire_token_lock(&path).await;
        let acquired_at = std::time::Instant::now();
        let ticked_at = ticker.await.unwrap();
        assert!(
            ticked_at < acquired_at,
            "the runtime stalled while waiting for the token lock"
        );
        drop(guard);
        holder.join().unwrap();
    }

    // ── TraktToken::is_valid ──────────────────────────────────────────────────

    #[test]
    fn token_is_valid_when_fresh() {
        let tok = test_token();
        assert!(tok.is_valid());
    }

    #[test]
    fn token_is_invalid_when_expired() {
        let tok = TraktToken {
            access_token: "x".into(),
            token_type: "Bearer".into(),
            expires_in: 0,
            refresh_token: "y".into(),
            created_at: 0,
            client_id: String::new(),
        };
        assert!(!tok.is_valid());
    }

    #[test]
    fn fresh_24h_token_is_valid() {
        // Trakt's 2025 switch to 24-hour access tokens: a just-issued one must
        // count as valid. The old 7-day refresh margin exceeded the 24h
        // lifetime and reported it expired, forcing a refresh on every check.
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let tok = TraktToken {
            access_token: "x".into(),
            token_type: "Bearer".into(),
            expires_in: 86_400,
            refresh_token: "y".into(),
            created_at: now,
            client_id: String::new(),
        };
        assert!(tok.is_valid());
    }

    // ── save / load token ─────────────────────────────────────────────────────

    #[test]
    fn save_and_load_token_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let token_path = dir.path().join("trakt_token.json");
        let mut api = TraktApi::new(
            "c",
            "s",
            "u",
            &token_path,
            "http://x",
            crate::SyncProxy::default(),
        )
        .unwrap();
        let tok = test_token();
        api.write_token_locked(&tok).unwrap();
        assert!(api.load_token().unwrap());
        let loaded = api.token.as_ref().unwrap();
        assert_eq!(loaded.access_token, "acc123");
        assert_eq!(loaded.refresh_token, "ref456");
    }

    #[test]
    fn load_token_returns_false_when_missing() {
        let tmp = NamedTempFile::new().unwrap();
        let path = tmp.path().with_extension("nonexistent");
        let mut api = TraktApi::new(
            "c",
            "s",
            "u",
            &path,
            "http://x",
            crate::SyncProxy::default(),
        )
        .unwrap();
        assert!(!api.load_token().unwrap());
    }

    #[test]
    fn save_token_is_atomic_and_replaces_existing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TraktApi::TOKEN_FILE_NAME);
        let api = TraktApi::new(
            "c",
            "s",
            "u",
            &path,
            "http://x",
            crate::SyncProxy::default(),
        )
        .unwrap();

        api.write_token_locked(&test_token()).unwrap();
        let mut second = test_token();
        second.access_token = "acc-new".into();
        second.refresh_token = "ref-new".into();
        api.write_token_locked(&second).unwrap();

        // Destination holds exactly the latest token JSON (atomically
        // replaced), with no leftover temporary files in the directory.
        let raw = std::fs::read_to_string(&path).unwrap();
        let parsed: TraktToken = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.access_token, "acc-new");
        assert_eq!(parsed.refresh_token, "ref-new");
        let entries: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name())
            .collect();
        assert_eq!(
            entries,
            vec![std::ffi::OsString::from(TraktApi::TOKEN_FILE_NAME)]
        );
    }

    #[tokio::test]
    async fn token_binding_rejects_other_client_id_and_supports_guarded_remove()
    {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TraktApi::TOKEN_FILE_NAME);
        let api_a = TraktApi::new(
            "client-a",
            "",
            "u",
            &path,
            "http://x",
            crate::SyncProxy::default(),
        )
        .unwrap();
        let api_b = TraktApi::new(
            "client-b",
            "",
            "u",
            &path,
            "http://x",
            crate::SyncProxy::default(),
        )
        .unwrap();
        let mut token = test_token();
        token.access_token = "access-a".into();
        api_a.save_token(&token).await.unwrap();

        assert_eq!(token_client_id_at(&path).as_deref(), Some("client-a"));
        let mut loader_b = api_b;
        assert!(
            !loader_b.load_token().unwrap(),
            "token bound to client-a must not load for client-b"
        );

        assert!(
            !remove_token_if_matches(&path, "other-access")
                .await
                .unwrap()
        );
        assert!(path.exists(), "non-matching token must stay on disk");
        assert!(remove_token_if_matches(&path, "access-a").await.unwrap());
        assert!(!path.exists(), "matching token must be removed");
    }

    #[tokio::test]
    async fn bind_token_client_id_adopts_legacy_token_without_overwriting_bound()
     {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TraktApi::TOKEN_FILE_NAME);
        let legacy = serde_json::json!({
            "access_token": "acc",
            "token_type": "Bearer",
            "expires_in": 3600,
            "refresh_token": "ref",
            "created_at": 1
        });
        std::fs::write(&path, serde_json::to_string(&legacy).unwrap()).unwrap();

        assert!(bind_token_client_id(&path, "client-a").await.unwrap());
        assert_eq!(token_client_id_at(&path).as_deref(), Some("client-a"));

        // Already-bound tokens are never reassigned by the legacy upgrade path.
        assert!(!bind_token_client_id(&path, "client-b").await.unwrap());
        assert_eq!(token_client_id_at(&path).as_deref(), Some("client-a"));

        // Missing and malformed files are left untouched.
        let missing = dir.path().join("missing.json");
        assert!(!bind_token_client_id(&missing, "client-a").await.unwrap());
        std::fs::write(&missing, "not-json").unwrap();
        assert!(!bind_token_client_id(&missing, "client-a").await.unwrap());
    }

    #[tokio::test]
    async fn refresh_token_skips_when_disk_already_refreshed() {
        let server = MockServer::start().await;
        // No /oauth/token mock is mounted: any refresh attempt would fail.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TraktApi::TOKEN_FILE_NAME);
        let writer = TraktApi::new(
            "cid",
            "csec",
            "user1",
            &path,
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        let mut fresh = test_token();
        fresh.access_token = "fresh_acc".into();
        fresh.refresh_token = "fresh_ref".into();
        writer.write_token_locked(&fresh).unwrap();

        let mut api = TraktApi::new(
            "cid",
            "csec",
            "user1",
            &path,
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        let mut stale = test_token();
        stale.access_token = "old_acc".into();
        stale.refresh_token = "old_ref".into();
        stale.expires_in = 0;
        stale.created_at = 0;
        api.token = Some(stale);

        api.refresh_token().await.unwrap();
        let tok = api.token.as_ref().unwrap();
        assert_eq!(tok.access_token, "fresh_acc");
        assert_eq!(tok.refresh_token, "fresh_ref");
    }

    #[tokio::test]
    async fn concurrent_ensure_auth_refreshes_once_and_shares_new_token() {
        let server = MockServer::start().await;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let expired = TraktToken {
            access_token: "old_acc".into(),
            token_type: "Bearer".into(),
            expires_in: 0,
            refresh_token: "old_ref".into(),
            created_at: 0,
            client_id: String::new(),
        };
        let fresh = TraktToken {
            access_token: "fresh_acc".into(),
            token_type: "Bearer".into(),
            expires_in: 86_400,
            refresh_token: "fresh_ref".into(),
            created_at: now,
            client_id: String::new(),
        };
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&fresh).unwrap()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TraktApi::TOKEN_FILE_NAME);
        let mut api1 = TraktApi::new(
            "cid",
            "csec",
            "user1",
            &path,
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        api1.write_token_locked(&expired).unwrap();
        let mut api2 = TraktApi::new(
            "cid",
            "csec",
            "user1",
            &path,
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        // Simulate a stale token already loaded before api1 refreshed.
        api2.token = Some(expired);

        let (r1, r2) = tokio::join!(api1.ensure_auth(), api2.ensure_auth());
        assert!(r1.unwrap());
        assert!(r2.unwrap());
        assert_eq!(api1.token.as_ref().unwrap().access_token, "fresh_acc");
        assert_eq!(api2.token.as_ref().unwrap().access_token, "fresh_acc");
        assert_eq!(api2.token.as_ref().unwrap().refresh_token, "fresh_ref");
    }

    // ── authorize_url ─────────────────────────────────────────────────────────

    #[tokio::test]
    async fn authorize_url_encodes_redirect() {
        let server = MockServer::start().await;
        let api = make_api(&server).await;
        let url = api.authorize_url("http://localhost:58000/trakt_auth");
        assert!(url.starts_with("https://auth.trakt.tv/oauth/authorize?"));
        assert!(url.contains("response_type=code"));
        assert!(url.contains("client_id=cid"));
        // The redirect URI's reserved characters must be percent-encoded.
        assert!(url.contains(
            "redirect_uri=http%3A%2F%2Flocalhost%3A58000%2Ftrakt_auth"
        ));
    }

    #[test]
    fn pkce_s256_matches_rfc7636_appendix_b_vector() {
        // RFC 7636 Appendix B standard test vector.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(pkce_s256_challenge(verifier), expected);
    }

    #[test]
    fn generate_pkce_pair_properties_and_url() {
        let a = generate_pkce_pair().unwrap();
        let b = generate_pkce_pair().unwrap();
        assert_eq!(a.code_verifier.len(), 43);
        assert_eq!(a.state.len(), 32);
        assert_eq!(a.code_challenge, pkce_s256_challenge(&a.code_verifier));
        assert_ne!(a.code_verifier, b.code_verifier);
        assert_ne!(a.state, b.state);
        assert!(
            a.code_verifier
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        );

        let dbg = format!("{a:?}");
        assert!(!dbg.contains(&a.code_verifier));
        assert!(!dbg.contains(&a.code_challenge));
        assert!(!dbg.contains(&a.state));

        let url = trakt_pkce_authorize_url(
            "cid",
            "http://localhost:58000/trakt_auth",
            &a.state,
            &a.code_challenge,
        );
        assert!(url.starts_with("https://auth.trakt.tv/oauth/authorize?"));
        assert!(url.contains("response_type=code"));
        assert!(url.contains("client_id=cid"));
        assert!(url.contains(
            "redirect_uri=http%3A%2F%2Flocalhost%3A58000%2Ftrakt_auth"
        ));
        assert!(url.contains(&format!("state={}", a.state)));
        assert!(url.contains(&format!("code_challenge={}", a.code_challenge)));
        assert!(url.contains("code_challenge_method=S256"));
    }

    #[tokio::test]
    async fn oauth_and_data_requests_use_separate_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let token_path = dir.path().join("trakt_token.json");
        let prod = TraktApi::new(
            "cid",
            "",
            "user1",
            &token_path,
            TraktApi::DEFAULT_BASE_URL,
            crate::SyncProxy::default(),
        )
        .unwrap();
        assert_eq!(prod.base_url, "https://api.trakt.tv");
        assert_eq!(prod.auth_base_url, "https://auth.trakt.tv");

        let api_server = MockServer::start().await;
        let auth_server = MockServer::start().await;

        let tok = test_token();
        Mock::given(method("POST"))
            .and(path("/oauth/device/code"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({
                    "device_code":      "dcode",
                    "user_code":        "ABCD-1234",
                    "verification_url": "https://auth.trakt.tv/activate",
                    "expires_in":       600,
                    "interval":         5,
                }),
            ))
            .expect(1)
            .mount(&auth_server)
            .await;
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&tok).unwrap()),
            )
            .expect(2)
            .mount(&auth_server)
            .await;
        Mock::given(method("POST"))
            .and(path("/sync/history"))
            .respond_with(
                ResponseTemplate::new(201)
                    .set_body_json(serde_json::json!({"added": {"movies": 1}})),
            )
            .expect(1)
            .mount(&api_server)
            .await;

        let mut api = TraktApi::new(
            "cid",
            "",
            "user1",
            &token_path,
            api_server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap()
        .with_auth_base_url(auth_server.uri());

        let _ = api.request_device_code().await.unwrap();
        let _ = api
            .exchange_code_with_pkce(
                "code123",
                "http://localhost:58000/trakt_auth",
                "verifier123",
            )
            .await
            .unwrap();
        api.refresh_token().await.unwrap();
        let _ = api
            .add_to_history(&[TraktHistoryItem {
                kind: TraktItemKind::Movie,
                ids: TraktIds {
                    tmdb: Some(1),
                    ..Default::default()
                },
                watched_at: None,
                episode: None,
            }])
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn exchange_code_with_pkce_omits_empty_client_secret() {
        let server = MockServer::start().await;
        let tok = test_token();
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .and(wiremock::matchers::body_json(serde_json::json!({
                "code": "auth_code_1",
                "client_id": "cid",
                "redirect_uri": "http://localhost:58000/trakt_auth",
                "grant_type": "authorization_code",
                "code_verifier": "verifier_abc",
            })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&tok).unwrap()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let token_path = dir.path().join("trakt_token.json");
        let mut api = TraktApi::new(
            "cid",
            "   ",
            "user1",
            &token_path,
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        let got = api
            .exchange_code_with_pkce(
                "auth_code_1",
                "http://localhost:58000/trakt_auth",
                "verifier_abc",
            )
            .await
            .unwrap();
        assert_eq!(got.access_token, tok.access_token);
    }

    #[tokio::test]
    async fn refresh_token_omits_secret_when_empty_and_keeps_legacy_fields_when_present()
     {
        let server = MockServer::start().await;
        let new_tok = TraktToken {
            access_token: "new_acc".into(),
            token_type: "Bearer".into(),
            expires_in: 86_400,
            refresh_token: "new_ref".into(),
            created_at: 1_000_000,
            client_id: String::new(),
        };

        // 1. Secret-less (PKCE public client) refresh omits client_secret and redirect_uri.
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .and(wiremock::matchers::body_json(serde_json::json!({
                "refresh_token": "ref456",
                "client_id": "cid",
                "grant_type": "refresh_token",
            })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&new_tok).unwrap()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let dir1 = tempfile::tempdir().unwrap();
        let path1 = dir1.path().join("trakt_token.json");
        let mut pkce_api = TraktApi::new(
            "cid",
            "",
            "user1",
            &path1,
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        pkce_api.token = Some(test_token());
        pkce_api.refresh_token().await.unwrap();
        assert_eq!(pkce_api.token.as_ref().unwrap().access_token, "new_acc");

        // 2. Legacy confidential client refresh includes client_secret and oob redirect_uri.
        let legacy_server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .and(wiremock::matchers::body_json(serde_json::json!({
                "refresh_token": "ref456",
                "client_id": "cid",
                "client_secret": "csec",
                "redirect_uri": "urn:ietf:wg:oauth:2.0:oob",
                "grant_type": "refresh_token",
            })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&new_tok).unwrap()),
            )
            .expect(1)
            .mount(&legacy_server)
            .await;

        let mut legacy_api = make_api(&legacy_server).await;
        legacy_api.token = Some(test_token());
        legacy_api.refresh_token().await.unwrap();
        assert_eq!(legacy_api.token.as_ref().unwrap().access_token, "new_acc");
    }

    #[tokio::test]
    async fn secret_less_refresh_succeeds_without_user_name()
    -> std::result::Result<(), Box<dyn std::error::Error>> {
        let server = MockServer::start().await;
        let new_tok = TraktToken {
            access_token: "builtin_acc".into(),
            token_type: "Bearer".into(),
            expires_in: 86_400,
            refresh_token: "builtin_ref".into(),
            created_at: 1_000_000,
            client_id: String::new(),
        };
        // The device-code (secret-less, username-less) client must refresh
        // with only `refresh_token` + `client_id` + `grant_type`.
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .and(wiremock::matchers::body_json(serde_json::json!({
                "refresh_token": "ref456",
                "client_id": "cid",
                "grant_type": "refresh_token",
            })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&new_tok)?),
            )
            .expect(1)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir()?;
        let token_path = dir.path().join("trakt_token.json");
        let mut api = TraktApi::new(
            "cid",
            "",
            "",
            &token_path,
            server.uri(),
            crate::SyncProxy::default(),
        )?;
        api.token = Some(test_token());
        api.refresh_token().await?;
        assert_eq!(
            api.token.as_ref().map(|t| t.access_token.as_str()),
            Some("builtin_acc")
        );
        Ok(())
    }

    #[tokio::test]
    async fn poll_device_token_omits_client_secret_when_empty() {
        let server = MockServer::start().await;
        let tok = test_token();
        Mock::given(method("POST"))
            .and(path("/oauth/device/token"))
            .and(wiremock::matchers::body_json(serde_json::json!({
                "code": "dcode",
                "client_id": "cid",
            })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&tok).unwrap()),
            )
            .expect(1)
            .mount(&server)
            .await;

        let dir = tempfile::tempdir().unwrap();
        let token_path = dir.path().join("trakt_token.json");
        let mut api = TraktApi::new(
            "cid",
            "",
            "user1",
            &token_path,
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        let got = api.poll_device_token("dcode", 0, 600).await.unwrap();
        assert_eq!(got.access_token, tok.access_token);
        let persisted =
            std::fs::read_to_string(&token_path).unwrap_or_default();
        assert!(
            persisted.is_empty(),
            "poll_device_token must defer persistence to the caller: {persisted}"
        );
    }

    #[tokio::test]
    async fn poll_device_token_fails_fast_on_terminal_400_error() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/oauth/device/token"))
            .respond_with(ResponseTemplate::new(400).set_body_json(
                serde_json::json!({
                    "error": "invalid_client",
                    "error_description": "Client authentication failed",
                }),
            ))
            .expect(1)
            .mount(&server)
            .await;

        let tmp = NamedTempFile::new().unwrap();
        let mut api = TraktApi::new(
            "cid",
            "",
            "user1",
            tmp.path(),
            server.uri(),
            crate::SyncProxy::default(),
        )
        .unwrap();
        let err = api.poll_device_token("dcode", 0, 600).await.unwrap_err();
        assert!(matches!(err, SyncError::Api { status: 400, .. }));
    }

    #[test]
    fn percent_encode_preserves_unreserved() {
        assert_eq!(percent_encode("aZ09-_.~"), "aZ09-_.~");
        assert_eq!(percent_encode("a b/c"), "a%20b%2Fc");
    }

    // ── request_device_code ───────────────────────────────────────────────────

    #[tokio::test]
    async fn request_device_code_parses_response() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/oauth/device/code"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({
                    "device_code":      "dcode",
                    "user_code":        "ABCD-1234",
                    "verification_url": "https://trakt.tv/activate",
                    "expires_in":       600,
                    "interval":         5,
                }),
            ))
            .mount(&server)
            .await;

        let api = make_api(&server).await;
        let resp = api.request_device_code().await.unwrap();
        assert_eq!(resp.device_code, "dcode");
        assert_eq!(resp.user_code, "ABCD-1234");
        assert_eq!(resp.expires_in, 600);
        assert_eq!(resp.interval, 5);
    }

    #[tokio::test]
    async fn requests_use_unified_user_agent() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/oauth/device/code"))
            .and(wiremock::matchers::header(
                "user-agent",
                etlp_core::UA_KISEKI,
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({
                    "device_code":      "d",
                    "user_code":        "U",
                    "verification_url": "https://trakt.tv/activate",
                    "expires_in":       600,
                    "interval":         5,
                }),
            ))
            .mount(&server)
            .await;

        let api = make_api(&server).await;
        // The mock only matches when the request carried `User-Agent: etlp`,
        // so a non-error result proves the unified agent was sent.
        assert!(api.request_device_code().await.is_ok());
    }

    #[tokio::test]
    async fn request_device_code_propagates_api_error() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/oauth/device/code"))
            .respond_with(
                ResponseTemplate::new(403).set_body_string("Forbidden"),
            )
            .mount(&server)
            .await;

        let api = make_api(&server).await;
        let err = api.request_device_code().await.unwrap_err();
        assert!(matches!(err, SyncError::Api { status: 403, .. }));
    }

    #[test]
    fn device_poll_sleep_secs_applies_progressive_backoff() {
        // Zero interval keeps mock tests instantaneous regardless of elapsed.
        assert_eq!(super::device_poll_sleep_secs(0, 0), 0);
        assert_eq!(super::device_poll_sleep_secs(0, 120), 0);
        assert_eq!(super::device_poll_sleep_secs(0, 300), 0);

        // base=5 backs off at 60s and 180s.
        assert_eq!(super::device_poll_sleep_secs(5, 0), 5);
        assert_eq!(super::device_poll_sleep_secs(5, 59), 5);
        assert_eq!(super::device_poll_sleep_secs(5, 60), 10);
        assert_eq!(super::device_poll_sleep_secs(5, 179), 10);
        assert_eq!(super::device_poll_sleep_secs(5, 180), 15);
        assert_eq!(super::device_poll_sleep_secs(5, 600), 15);

        // Server interval > backoff threshold is never shortened.
        assert_eq!(super::device_poll_sleep_secs(20, 0), 20);
        assert_eq!(super::device_poll_sleep_secs(20, 60), 20);
        assert_eq!(super::device_poll_sleep_secs(20, 180), 20);
    }

    // ── poll_device_token ─────────────────────────────────────────────────────

    #[tokio::test]
    async fn poll_device_token_succeeds_on_first_200() {
        let server = MockServer::start().await;
        let tok = test_token();
        Mock::given(method("POST"))
            .and(path("/oauth/device/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({
                    "access_token":  tok.access_token,
                    "token_type":    tok.token_type,
                    "expires_in":    tok.expires_in,
                    "refresh_token": tok.refresh_token,
                    "created_at":    tok.created_at,
                }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        let result = api.poll_device_token("dcode", 0, 600).await.unwrap();
        assert_eq!(result.access_token, "acc123");
    }

    #[tokio::test]
    async fn poll_device_token_times_out() {
        let server = MockServer::start().await;
        // Never respond with success.
        Mock::given(method("POST"))
            .and(path("/oauth/device/token"))
            .respond_with(ResponseTemplate::new(400).set_body_json(
                serde_json::json!({"error": "authorization_pending"}),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        // expires_in=0 so the deadline is already past on first check.
        let err = api.poll_device_token("dcode", 0, 0).await.unwrap_err();
        assert!(matches!(err, SyncError::DeviceFlowTimeout));
    }

    // ── refresh_token ─────────────────────────────────────────────────────────

    #[tokio::test]
    async fn refresh_token_updates_stored_token() {
        let server = MockServer::start().await;
        let new_tok = TraktToken {
            access_token: "new_acc".into(),
            token_type: "Bearer".into(),
            expires_in: 7_776_000,
            refresh_token: "new_ref".into(),
            created_at: 1_000_000,
            client_id: String::new(),
        };
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(serde_json::to_value(&new_tok).unwrap()),
            )
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        api.refresh_token().await.unwrap();
        assert_eq!(api.token.as_ref().unwrap().access_token, "new_acc");
    }

    #[tokio::test]
    async fn refresh_token_fails_without_token() {
        let server = MockServer::start().await;
        let mut api = make_api(&server).await;
        let err = api.refresh_token().await.unwrap_err();
        assert!(matches!(err, SyncError::InvalidRefreshToken));
    }

    #[tokio::test]
    async fn ensure_auth_propagates_refresh_failure() {
        let server = MockServer::start().await;
        // Trakt's real rejected/expired refresh-token response.
        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .respond_with(ResponseTemplate::new(400).set_body_json(
                serde_json::json!({
                    "error": "invalid_grant",
                    "error_description": "The provided authorization grant is invalid."
                }),
            ))
            .expect(1)
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        let mut expired = test_token();
        expired.expires_in = 0;
        expired.created_at = 0;
        api.token = Some(expired);

        let err = api.ensure_auth().await.unwrap_err();
        assert!(matches!(err, SyncError::InvalidRefreshToken));
    }

    // ── add_to_history ────────────────────────────────────────────────────────

    #[tokio::test]
    async fn add_to_history_posts_correct_payload() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/sync/history"))
            .respond_with(ResponseTemplate::new(201).set_body_json(
                serde_json::json!({
                    "added":     { "movies": 1, "episodes": 0 },
                    "not_found": { "movies": [], "episodes": [] },
                }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let items = vec![TraktHistoryItem {
            kind: TraktItemKind::Movie,
            ids: TraktIds {
                imdb: Some("tt1234567".into()),
                ..Default::default()
            },
            episode: None,
            watched_at: None,
        }];
        let resp = api.add_to_history(&items).await.unwrap();
        let added_movies = resp
            .get("added")
            .and_then(|a| a.get("movies"))
            .and_then(|m| m.as_u64());
        assert_eq!(added_movies, Some(1));
    }

    // ── scrobble ──────────────────────────────────────────────────────────────

    #[tokio::test]
    async fn scrobble_stop_posts_progress_to_stop_endpoint() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/scrobble/stop"))
            .and(wiremock::matchers::body_partial_json(serde_json::json!({
                "progress": 100.0,
                "episode": { "ids": { "tvdb": 42 } },
            })))
            .respond_with(ResponseTemplate::new(201).set_body_json(
                serde_json::json!({ "action": "scrobble", "progress": 100.0 }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let item = TraktHistoryItem {
            kind: TraktItemKind::Episode,
            ids: TraktIds {
                tvdb: Some(42),
                ..Default::default()
            },
            episode: None,
            watched_at: None,
        };
        let resp = api
            .scrobble(ScrobbleAction::Stop, &item, 100.0)
            .await
            .unwrap();
        assert_eq!(
            resp.get("action").and_then(|a| a.as_str()),
            Some("scrobble")
        );
    }

    #[tokio::test]
    async fn scrobble_pause_uses_pause_endpoint() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/scrobble/pause"))
            .respond_with(ResponseTemplate::new(201).set_body_json(
                serde_json::json!({ "action": "pause", "progress": 45.0 }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let item = TraktHistoryItem {
            kind: TraktItemKind::Episode,
            ids: TraktIds {
                tvdb: Some(7),
                ..Default::default()
            },
            episode: None,
            watched_at: None,
        };
        let resp = api
            .scrobble(ScrobbleAction::Pause, &item, 45.0)
            .await
            .unwrap();
        assert_eq!(resp.get("action").and_then(|a| a.as_str()), Some("pause"));
    }

    #[tokio::test]
    async fn scrobble_conflict_is_treated_as_noop() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/scrobble/stop"))
            .respond_with(ResponseTemplate::new(409))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let item = TraktHistoryItem {
            kind: TraktItemKind::Movie,
            ids: TraktIds {
                imdb: Some("tt1".into()),
                ..Default::default()
            },
            episode: None,
            watched_at: None,
        };
        // A 409 (scrobble already in flight) must resolve to Ok, not an error.
        let resp = api
            .scrobble(ScrobbleAction::Stop, &item, 100.0)
            .await
            .unwrap();
        assert_eq!(
            resp.get("ignored").and_then(|v| v.as_str()),
            Some("conflict")
        );
    }

    #[tokio::test]
    async fn scrobble_episode_with_season_uses_show_format() {
        let server = MockServer::start().await;
        // An episode located by season/number must be sent as show + episode,
        // which is the match Trakt resolves reliably (no 404).
        Mock::given(method("POST"))
            .and(path("/scrobble/pause"))
            .and(wiremock::matchers::body_partial_json(serde_json::json!({
                "progress": 35.0,
                "show": { "ids": { "tvdb": 121 } },
                "episode": { "season": 2, "number": 5 },
            })))
            .respond_with(ResponseTemplate::new(201).set_body_json(
                serde_json::json!({ "action": "pause", "progress": 35.0 }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let item = TraktHistoryItem {
            kind: TraktItemKind::Episode,
            ids: TraktIds {
                tvdb: Some(121),
                ..Default::default()
            },
            episode: Some(TraktEpisode {
                season: 2,
                number: 5,
            }),
            watched_at: None,
        };
        let resp = api
            .scrobble(ScrobbleAction::Pause, &item, 35.0)
            .await
            .unwrap();
        assert_eq!(resp.get("action").and_then(|a| a.as_str()), Some("pause"));
    }

    #[tokio::test]
    async fn add_to_history_episode_with_season_uses_shows() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/sync/history"))
            .and(wiremock::matchers::body_partial_json(serde_json::json!({
                "shows": [{
                    "ids": { "tvdb": 121 },
                    "seasons": [{
                        "number": 2,
                        "episodes": [{ "number": 5 }],
                    }],
                }],
            })))
            .respond_with(ResponseTemplate::new(201).set_body_json(
                serde_json::json!({
                    "added": { "movies": 0, "episodes": 1 },
                }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let items = vec![TraktHistoryItem {
            kind: TraktItemKind::Episode,
            ids: TraktIds {
                tvdb: Some(121),
                ..Default::default()
            },
            episode: Some(TraktEpisode {
                season: 2,
                number: 5,
            }),
            watched_at: None,
        }];
        let resp = api.add_to_history(&items).await.unwrap();
        let added = resp
            .get("added")
            .and_then(|a| a.get("episodes"))
            .and_then(serde_json::Value::as_u64);
        assert_eq!(added, Some(1));
    }

    // ── get_watch_history ─────────────────────────────────────────────────────

    #[tokio::test]
    async fn get_watch_history_returns_list() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/users/me/history/movies/42"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!([
                    { "id": 1, "watched_at": "2024-01-01T00:00:00Z",
                      "action": "watch", "type": "movie" }
                ]),
            ))
            .expect(1)
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let hist = api.get_watch_history("movie", 42).await.unwrap();
        assert_eq!(hist.len(), 1);
    }

    #[tokio::test]
    async fn get_watch_history_returns_empty_on_404() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/users/me/history/movies/99"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let hist = api.get_watch_history("movie", 99).await.unwrap();
        assert!(hist.is_empty());
    }

    #[tokio::test]
    async fn get_watch_history_uses_me_even_with_empty_user_name()
    -> std::result::Result<(), Box<dyn std::error::Error>> {
        let server = MockServer::start().await;
        // The legacy per-user path must never be requested.
        Mock::given(method("GET"))
            .and(path("/users//history/episodes/7"))
            .respond_with(ResponseTemplate::new(200))
            .expect(0)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/users/me/history/episodes/7"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!([
                    { "id": 3, "watched_at": "2025-02-02T00:00:00Z",
                      "action": "watch", "type": "episode" }
                ]),
            ))
            .expect(1)
            .mount(&server)
            .await;

        let tmp = NamedTempFile::new()?;
        let mut api = TraktApi::new(
            "cid",
            "",
            "",
            tmp.path(),
            server.uri(),
            crate::SyncProxy::default(),
        )?;
        api.token = Some(test_token());
        assert!(api.legacy_user_id().is_empty());
        let hist = api.get_watch_history("episode", 7).await?;
        assert_eq!(hist.len(), 1);
        Ok(())
    }

    // ── get_user_settings ─────────────────────────────────────────────────────

    #[tokio::test]
    async fn get_user_settings_parses_username_and_slug()
    -> std::result::Result<(), Box<dyn std::error::Error>> {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/users/settings"))
            .and(wiremock::matchers::header("authorization", "Bearer acc123"))
            .and(wiremock::matchers::header("trakt-api-key", "cid"))
            .and(wiremock::matchers::header("trakt-api-version", "2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({
                    "user": {
                        "username": "kiseki-tester",
                        "private": false,
                        "ids": { "slug": "kiseki-tester", "uuid": "abc" }
                    },
                    "account": { "timezone": "Asia/Shanghai" }
                }),
            ))
            .expect(1)
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let profile = api.get_user_settings().await?;
        assert_eq!(
            profile,
            TraktUserProfile {
                username: "kiseki-tester".to_owned(),
                slug: Some("kiseki-tester".to_owned()),
            }
        );
        Ok(())
    }

    #[tokio::test]
    async fn get_user_settings_tolerates_missing_slug()
    -> std::result::Result<(), Box<dyn std::error::Error>> {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/users/settings"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({ "user": { "username": "  solo  " } }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let profile = api.get_user_settings().await?;
        assert_eq!(profile.username, "solo");
        assert_eq!(profile.slug, None);
        Ok(())
    }

    #[tokio::test]
    async fn get_user_settings_errors_without_username()
    -> std::result::Result<(), Box<dyn std::error::Error>> {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/users/settings"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!({ "user": { "private": false } }),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let err = api.get_user_settings().await.err();
        assert!(matches!(
            err,
            Some(SyncError::MissingField {
                field: "user.username"
            })
        ));
        Ok(())
    }

    #[tokio::test]
    async fn get_user_settings_surfaces_api_errors()
    -> std::result::Result<(), Box<dyn std::error::Error>> {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/users/settings"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let err = api.get_user_settings().await.err();
        assert!(matches!(err, Some(SyncError::Api { status: 401, .. })));
        Ok(())
    }

    // ── id_lookup ─────────────────────────────────────────────────────────────

    #[tokio::test]
    async fn id_lookup_returns_results() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/search/imdb/tt0000001"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!([
                    { "type": "movie",
                      "score": 1000,
                      "movie": { "title": "Test", "year": 2000,
                                 "ids": { "trakt": 1, "imdb": "tt0000001" } } }
                ]),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let res = api.id_lookup("imdb", "tt0000001", None).await.unwrap();
        assert_eq!(res.len(), 1);
        assert_eq!(res.first().and_then(|v| v["type"].as_str()), Some("movie"));
    }

    // ── resolve_trakt_id ────────────────────────────────────────────────────────

    #[tokio::test]
    async fn resolve_trakt_id_extracts_episode_id_from_tvdb() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/search/tvdb/555"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!([
                    { "type": "episode",
                      "episode": { "season": 1, "number": 3,
                                   "ids": { "trakt": 42, "tvdb": 555 } },
                      "show": { "ids": { "trakt": 7 } } }
                ]),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let ids = TraktIds {
            tvdb: Some(555),
            ..Default::default()
        };
        let resolved = api.resolve_trakt_id(TraktItemKind::Episode, &ids).await;
        // The episode's own Trakt id is returned, not the show's.
        assert_eq!(resolved, Some(42));
    }

    #[tokio::test]
    async fn resolve_trakt_id_returns_none_without_ids() {
        let server = MockServer::start().await;
        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let resolved = api
            .resolve_trakt_id(TraktItemKind::Episode, &TraktIds::default())
            .await;
        assert_eq!(resolved, None);
    }

    #[tokio::test]
    async fn resolve_show_target_returns_trakt_id_and_slug() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/search/tmdb/211089"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!([
                    {
                        "type": "show",
                        "show": {
                            "title": "The Apothecary Diaries",
                            "ids": {
                                "trakt": 202569,
                                "slug": "the-apothecary-diaries",
                                "tmdb": 211089
                            }
                        }
                    }
                ]),
            ))
            .expect(1)
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let ids = TraktIds {
            tmdb: Some(211089),
            ..Default::default()
        };
        let resolved = api.resolve_show_target(&ids).await;
        assert_eq!(
            resolved,
            Some(TraktResolvedIds {
                trakt: 202569,
                slug: Some("the-apothecary-diaries".to_owned()),
            })
        );
    }

    // ── sync_history ──────────────────────────────────────────────────────────

    #[tokio::test]
    async fn sync_history_skips_already_watched() {
        let server = MockServer::start().await;
        // History check returns existing entry.
        Mock::given(method("GET"))
            .and(path("/users/me/history/episodes/7"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!([{ "id": 99, "watched_at": "2024-01-01T00:00:00Z" }]),
            ))
            .mount(&server)
            .await;
        // /sync/history should NOT be called.

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let items = vec![TraktHistoryItem {
            kind: TraktItemKind::Episode,
            ids: TraktIds {
                trakt: Some(7),
                ..Default::default()
            },
            episode: None,
            watched_at: None,
        }];
        let count = sync_history(&api, items).await.unwrap();
        assert_eq!(count, 0);
    }

    // ── TraktShowHistory ──────────────────────────────────────────────────────

    #[test]
    fn trakt_show_history_is_watched_matching() {
        let mut history = TraktShowHistory::default();
        history.tvdb_ids.insert(12345);
        history.tmdb_ids.insert(67890);
        history.imdb_ids.insert("tt9999999".into());
        history.season_episodes.insert((1, 5));

        // Matches by TVDB ID regardless of season/number
        let mut p1 = std::collections::BTreeMap::new();
        p1.insert("Tvdb".into(), "12345".into());
        assert!(history.is_watched(&p1, Some(2), Some(1)));

        // Matches by TMDB ID
        let mut p2 = std::collections::BTreeMap::new();
        p2.insert("tmdb".into(), "67890".into());
        assert!(history.is_watched(&p2, None, None));

        // Matches by IMDb ID
        let mut p3 = std::collections::BTreeMap::new();
        p3.insert("IMDb".into(), "tt9999999".into());
        assert!(history.is_watched(&p3, None, None));

        // Fallback to (season, number)
        let empty_map = std::collections::BTreeMap::new();
        assert!(history.is_watched(&empty_map, Some(1), Some(5)));
        assert!(!history.is_watched(&empty_map, Some(1), Some(6)));
        assert!(!history.is_watched(&empty_map, Some(2), Some(5)));
    }

    #[tokio::test]
    async fn show_watch_history_parses_response() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/sync/history/shows/42"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                serde_json::json!([
                    {
                        "id": 100,
                        "watched_at": "2026-01-01T00:00:00Z",
                        "action": "watch",
                        "type": "episode",
                        "episode": {
                            "season": 1,
                            "number": 2,
                            "title": "Ep 2",
                            "ids": {
                                "trakt": 200,
                                "tvdb": 11869967,
                                "tmdb": 7451589,
                                "imdb": "tt1234567"
                            }
                        }
                    }
                ]),
            ))
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let hist = api.show_watch_history(42).await.unwrap();
        assert!(hist.tvdb_ids.contains(&11869967));
        assert!(hist.tmdb_ids.contains(&7451589));
        assert!(hist.imdb_ids.contains("tt1234567"));
        assert!(hist.season_episodes.contains(&(1, 2)));
    }

    #[tokio::test]
    async fn resolve_show_target_short_circuits_when_trakt_id_known_without_slug()
     {
        let server = MockServer::start().await;
        // Must NOT call /search when numeric `trakt` ID is already present.
        Mock::given(method("GET"))
            .and(path("/search/tmdb/211089"))
            .respond_with(ResponseTemplate::new(200))
            .expect(0)
            .mount(&server)
            .await;

        let mut api = make_api(&server).await;
        api.token = Some(test_token());
        let ids = TraktIds {
            trakt: Some(202569),
            tmdb: Some(211089),
            ..Default::default()
        };
        assert_eq!(
            api.resolve_show_target(&ids).await,
            Some(TraktResolvedIds {
                trakt: 202569,
                slug: None,
            })
        );
    }
}
