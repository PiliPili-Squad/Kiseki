//! Assemble the axum `Router` with all registered routes.

use std::net::{IpAddr, Ipv6Addr};
use std::sync::OnceLock;

use axum::Router;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::StatusCode;
use axum::http::header::HOST;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use serde_json::json;
use tower_http::trace::{DefaultOnFailure, DefaultOnResponse, TraceLayer};
use tracing::Level;

use crate::routes::download::{action_route, dl_route, gui_route, pl_route};
use crate::routes::media::send_media_file;
use crate::routes::play::{emby_to_local_player, plex_to_local_player};
use crate::routes::util::{
    miss_runtime_start_sec, open_folder_route, play_media_file, trakt_auth,
};
use crate::state::SharedState;

// ── Route path constants ──────────────────────────────────────────────────────

pub const ROUTE_HEALTH: &str = "/";
pub const ROUTE_FAVICON: &str = "/favicon.ico";

/// Primary entry point (Kiseki route, same handler as `ROUTE_ETLP` and `ROUTE_EMBY`).
pub const ROUTE_KISEKI: &str = "/kiseki";
/// Legacy alias kept for backward compatibility with older userscripts.
pub const ROUTE_ETLP: &str = "/etlp";
pub const ROUTE_EMBY: &str = "/embyToLocalPlayer";
pub const ROUTE_PLEX: &str = "/plexToLocalPlayer";

pub const ROUTE_GUI: &str = "/gui";
pub const ROUTE_DL: &str = "/dl";
pub const ROUTE_PL: &str = "/pl";
pub const ROUTE_ACTION: &str = "/action";

pub const ROUTE_SEND_MEDIA_FILE: &str = "/send_media_file";
pub const ROUTE_MISS_RUNTIME_START_SEC: &str = "/miss_runtime_start_sec";
pub const ROUTE_TRAKT_AUTH: &str = "/trakt_auth";
pub const ROUTE_OPEN_FOLDER: &str = "/openFolder";
pub const ROUTE_PLAY_MEDIA_FILE: &str = "/playMediaFile";

// ── Router ────────────────────────────────────────────────────────────────────

/// Build the complete axum `Router` with strict loopback `Host` validation.
///
/// Equivalent to [`build_router_for_bind`] with `127.0.0.1`.
pub fn build_router(state: SharedState) -> Router {
    build_router_for_bind(state, IpAddr::from([127, 0, 0, 1]))
}

/// Build the complete axum `Router`, wiring up all routes and injecting
/// `state` as axum [`State`] into every handler.
///
/// The `Host` validation middleware is always installed. On loopback binds it
/// allows `localhost` (with optional trailing dot), IP literals, the local
/// hostname (and `.local`), `dev.allowed_hosts`, and `dev.server_side_href`.
/// On non-loopback binds (e.g. `0.0.0.0` for LAN / `server_side_href` remote
/// fallback) it additionally allows single-label hostnames and local/tailnet
/// suffixes (`.local`, `.lan`, `.home`, `.internal`, `.ts.net`), while still
/// rejecting public domains like `evil.example` against DNS rebinding.
pub fn build_router_for_bind(state: SharedState, bind_ip: IpAddr) -> Router {
    let host_state = (state.clone(), bind_ip.is_loopback());
    Router::new()
        // Health / favicon
        .route(ROUTE_HEALTH, get(health))
        .route(ROUTE_FAVICON, get(health))
        // Primary ToLocalPlayer endpoints.
        // /kiseki, /etlp, and /embyToLocalPlayer share the exact same handler
        // so clients and userscripts can upgrade independently without breaking.
        .route(ROUTE_KISEKI, post(emby_to_local_player))
        .route(ROUTE_ETLP, post(emby_to_local_player))
        .route(ROUTE_EMBY, post(emby_to_local_player))
        .route(ROUTE_PLEX, post(plex_to_local_player))
        // Download manager endpoints
        .route(ROUTE_GUI, post(gui_route))
        .route(ROUTE_DL, post(dl_route))
        .route(ROUTE_PL, post(pl_route))
        .route(ROUTE_ACTION, post(action_route))
        // Utility endpoints
        .route(ROUTE_SEND_MEDIA_FILE, get(send_media_file))
        .route(ROUTE_MISS_RUNTIME_START_SEC, get(miss_runtime_start_sec))
        .route(ROUTE_TRAKT_AUTH, get(trakt_auth))
        .route(ROUTE_OPEN_FOLDER, post(open_folder_route))
        .route(ROUTE_PLAY_MEDIA_FILE, post(play_media_file))
        .with_state(state)
        // The play endpoints receive full season episode lists which can exceed
        // axum's 2 MB default on large series. 32 MB covers any realistic
        // payload while still bounding the server against runaway requests.
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        // Log every request/response at INFO so 422 rejections and routing
        // mismatches are visible even when the handler itself is never called.
        // Redact `token=` query values before formatting the span so
        // `http_server_token` never leaks even when `dev.mix_log = false`.
        // Note: NormalizePathLayer is applied in main.rs, wrapping this Router
        // as the outermost service so it runs before routing decisions are made.
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(|request: &Request| {
                    let uri = crate::platform::redact_uri_token(
                        &request.uri().to_string(),
                    );
                    tracing::info_span!(
                        "request",
                        method = %request.method(),
                        uri = %uri,
                        version = ?request.version(),
                    )
                })
                .on_response(DefaultOnResponse::new().level(Level::INFO))
                .on_failure(DefaultOnFailure::new().level(Level::ERROR)),
        )
        // Always guard against DNS rebinding. Missing Host is allowed so
        // non-browser/tower requests keep working; no Origin allowlist is
        // applied because the userscript legitimately calls the local server
        // from media-server pages on other origins.
        .layer(middleware::from_fn_with_state(host_state, validate_host))
}

/// Cached lowercased local machine hostname (if available).
fn local_hostname() -> Option<&'static str> {
    static HOST: OnceLock<Option<String>> = OnceLock::new();
    HOST.get_or_init(|| {
        sysinfo::System::host_name()
            .map(|h| h.trim().trim_end_matches('.').to_ascii_lowercase())
            .filter(|h| !h.is_empty())
    })
    .as_deref()
}

/// Validate the `Host` header when present.
async fn validate_host(
    State((state, strict_loopback)): State<(SharedState, bool)>,
    req: Request,
    next: Next,
) -> Response {
    let configured_hosts = state
        .config
        .read()
        .ok()
        .map(|cfg| {
            if cfg.dev.allowed_hosts.is_empty()
                && cfg.dev.server_side_href.is_none()
            {
                return Vec::new();
            }
            let mut hosts: Vec<String> = cfg
                .dev
                .allowed_hosts
                .iter()
                .filter_map(|h| normalize_host_entry(h))
                .collect();
            if let Some(configured) = cfg
                .dev
                .server_side_href
                .as_deref()
                .and_then(configured_url_host)
            {
                hosts.push(configured);
            }
            hosts
        })
        .unwrap_or_default();
    let mut hosts = req.headers().get_all(HOST).iter();
    if let Some(first) = hosts.next() {
        let valid = first.to_str().ok().is_some_and(|h| {
            is_allowed_host(h, &configured_hosts, strict_loopback)
        }) && hosts.next().is_none();
        if !valid {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": {
                        "code": "host_not_allowed",
                        "message": "request Host header is not allowed; add it to [dev].allowed_hosts in Kiseki settings",
                    }
                })),
            )
                .into_response();
        }
    }
    next.run(req).await
}

fn configured_url_host(href: &str) -> Option<String> {
    let url = url::Url::parse(href.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.host_str().and_then(normalize_host_entry)
}

/// Normalize a user-entered host entry: accept `host`, `host:port`,
/// `[ipv6]`, `[ipv6]:port`, and strip a trailing FQDN dot. Returns the
/// host-only lowercase form used by `is_allowed_host`.
fn normalize_host_entry(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[')
        && let Some(end) = rest.find(']')
    {
        let host = rest.get(..end)?.trim();
        return (!host.is_empty()).then(|| host.to_ascii_lowercase());
    }
    if trimmed.matches(':').count() == 1
        && let Some((host, port)) = trimmed.split_once(':')
        && !host.is_empty()
        && port.parse::<u16>().is_ok()
    {
        return Some(host.trim_end_matches('.').to_ascii_lowercase());
    }
    Some(trimmed.trim_end_matches('.').to_ascii_lowercase())
}

fn is_allowed_host(
    host: &str,
    configured_hosts: &[String],
    strict_loopback: bool,
) -> bool {
    if host.is_empty() {
        return false;
    }
    let lower = host.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return false;
        };
        if rest[..end].parse::<Ipv6Addr>().is_err() {
            return false;
        }
        let after = &rest[end + 1..];
        return after.is_empty()
            || after.strip_prefix(':').is_some_and(valid_port);
    }
    let (name, port_valid) = match lower.split_once(':') {
        Some((name, port)) => (name, valid_port(port)),
        None => (lower.as_str(), true),
    };
    if !port_valid {
        return false;
    }
    let name = name.strip_suffix('.').unwrap_or(name);
    if name == "localhost" || name.parse::<IpAddr>().is_ok() {
        return true;
    }
    if let Some(host_name) = local_hostname()
        && (name == host_name
            || name
                .strip_suffix(".local")
                .is_some_and(|prefix| prefix == host_name))
    {
        return true;
    }
    if !strict_loopback && is_lan_or_tailnet_hostname(name) {
        return true;
    }
    configured_hosts.iter().any(|configured| {
        configured.strip_suffix('.').unwrap_or(configured) == name
    })
}

fn is_lan_or_tailnet_hostname(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    // Single-label hosts (e.g. `nas`, `my-pc`) or private/tailnet suffixes.
    !name.contains('.')
        || [".local", ".lan", ".home", ".internal", ".ts.net"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

fn valid_port(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u16>().is_ok()
}

/// `GET /` – simple liveness probe.
async fn health() -> StatusCode {
    StatusCode::OK
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use tower::ServiceExt as _;

    use super::{ROUTE_HEALTH, build_router};
    use crate::state::test_helpers::test_state;

    fn health_request(host: Option<&str>) -> Request<Body> {
        let mut builder =
            Request::builder().method(Method::GET).uri(ROUTE_HEALTH);
        if let Some(host) = host {
            builder = builder.header("host", host);
        }
        builder.body(Body::empty()).expect("request")
    }

    #[tokio::test]
    async fn host_check_allows_local_hosts_and_missing_host() {
        let (state, _dir) = test_state();
        let app = build_router(state);
        for host in [
            None,
            Some("localhost"),
            Some("localhost."),
            Some("LOCALHOST:58000"),
            Some("127.0.0.1"),
            Some("127.0.0.1:58000"),
            Some("[::1]"),
            Some("[::1]:58000"),
            Some("192.168.1.10:58000"),
            Some("10.0.0.5"),
            Some("[fe80::1]:58000"),
            Some("[::2]"),
        ] {
            let res = app
                .clone()
                .oneshot(health_request(host))
                .await
                .expect("oneshot");
            assert_eq!(res.status(), StatusCode::OK, "host={host:?}");
        }
    }

    #[tokio::test]
    async fn host_check_allows_configured_hostnames() {
        let (state, _dir) = test_state();
        if let Ok(mut cfg) = state.config.write() {
            cfg.dev.allowed_hosts =
                vec!["nas.local:8096".into(), "NAS.local.".into()];
            cfg.dev.server_side_href =
                Some("http://media.example:58000".into());
        }
        let app = build_router(state);
        for host in
            ["nas.local:58000", "NAS.local:58000", "media.example:58000"]
        {
            let res = app
                .clone()
                .oneshot(health_request(Some(host)))
                .await
                .expect("oneshot");
            assert_eq!(res.status(), StatusCode::OK, "host={host}");
        }
    }

    #[tokio::test]
    async fn host_check_rejection_returns_structured_json_error() {
        let (state, _dir) = test_state();
        let app = build_router(state);
        let res = app
            .oneshot(health_request(Some("evil.example:58000")))
            .await
            .expect("oneshot");
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .expect("body");
        let val: serde_json::Value =
            serde_json::from_slice(&bytes).expect("json");
        assert_eq!(
            val.pointer("/error/code").and_then(|v| v.as_str()),
            Some("host_not_allowed")
        );
    }

    #[tokio::test]
    async fn host_check_rejects_non_local_and_malformed_hosts() {
        let (state, _dir) = test_state();
        let app = build_router(state);
        for host in [
            "evil.example",
            "localhost.evil.example",
            "127.0.0.1.evil",
            "localhost:",
            "localhost:not-a-port",
            "[::1",
            "::1",
        ] {
            let res = app
                .clone()
                .oneshot(health_request(Some(host)))
                .await
                .expect("oneshot");
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "host={host:?}");
        }
    }

    #[tokio::test]
    async fn host_check_non_loopback_allows_lan_but_rejects_public_domains() {
        use std::net::IpAddr;

        let (state, _dir) = test_state();
        let app =
            super::build_router_for_bind(state, IpAddr::from([0, 0, 0, 0]));
        for host in [
            "nas:58000",
            "nas.local:58000",
            "nas.local.",
            "my-pc.lan:58000",
            "my-pc.tail1234.ts.net:58000",
            "192.168.1.20:58000",
        ] {
            let res = app
                .clone()
                .oneshot(health_request(Some(host)))
                .await
                .expect("oneshot");
            assert_eq!(res.status(), StatusCode::OK, "host={host}");
        }
        for host in ["evil.example", "evil.example:58000", "nas.local.evil.com"]
        {
            let res = app
                .clone()
                .oneshot(health_request(Some(host)))
                .await
                .expect("oneshot");
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "host={host}");
        }
    }
}
