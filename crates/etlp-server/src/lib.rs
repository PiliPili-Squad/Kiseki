//! HTTP server layer for etlp.
//!
//! This crate wires up the axum router that the `etlp` binary serves:
//! - **[`AppState`]** holds all cross-request shared state behind the correct
//!   synchronisation primitives.
//! - **[`build_router`]** assembles the full route table.
//! - **[`platform`]** contains cross-platform helpers for process management,
//!   folder opening, and path conversion.

pub mod error;
pub mod platform;
pub mod playback_notify;
pub mod router;
pub mod routes;
pub mod state;
pub mod sync_notify;

pub use error::{Result, ServerError};
pub use playback_notify::{
    PlaybackFailure, PlaybackNotifySender, dedupe_key_for,
};
pub use router::{build_router, build_router_for_bind};
pub use state::{AppState, SharedState};
pub use sync_notify::{
    BangumiSyncDiagnostic, FormattedNotification, NotifyLang, PlaybackMeta,
    SyncBatchSummary, SyncNotifySender, SyncOutcome, SyncPlatform,
    SyncPlatformResult, SyncRecord, ToastRow, build_playback_web_url,
    sanitize_host_label, seed_next_record_id,
};
