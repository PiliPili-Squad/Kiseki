//! Playback failure events shared between the HTTP server and its host.
//!
//! The HTTP play endpoints answer `200` before the player is spawned so a
//! media-server page is never left waiting on a season playlist fetch. That
//! means a spawn or initialization failure can no longer reach the browser.
//! Instead such failures are published on this channel, which the GUI
//! subscribes to in order to raise an OS notification and record the failure in
//! the Overview "recent playback errors" surface. In headless CLI mode no
//! sender is registered and the failure is only logged.

use std::time::{SystemTime, UNIX_EPOCH};

/// A user-visible playback failure raised after a request was accepted.
///
/// One record per failed launch attempt. `dedupe_key` identifies the
/// session/item pair so a host that keeps a recent-error list can replace an
/// existing entry instead of appending an unbounded stream of duplicates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaybackFailure {
    /// Playback session that failed (`SESSION_COUNTER` value).
    pub session_id: u64,
    /// Item title shown to the user (usually the media title).
    pub item_title: String,
    /// Episode index within the season, when known.
    pub episode: Option<i64>,
    /// Stable machine-readable failure code (e.g. `player_spawn_failed`).
    pub code: String,
    /// Human-readable reason suitable for a notification body.
    pub reason: String,
    /// Wall-clock time of the failure in milliseconds since the Unix epoch.
    pub timestamp_ms: u64,
    /// Stable key used to collapse repeated failures for the same session/item.
    pub dedupe_key: String,
}

/// Host-side receiver end of the playback failure channel.
pub type PlaybackNotifySender =
    tokio::sync::mpsc::UnboundedSender<PlaybackFailure>;

impl PlaybackFailure {
    /// Build a failure record, stamping it with the current time and a
    /// session/item dedupe key.
    #[must_use]
    pub fn new(
        session_id: u64,
        item_title: impl Into<String>,
        episode: Option<i64>,
        code: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        let item_title = item_title.into();
        Self {
            session_id,
            dedupe_key: dedupe_key_for(session_id, &item_title, episode),
            item_title,
            episode,
            code: code.into(),
            reason: reason.into(),
            timestamp_ms: now_ms(),
        }
    }
}

/// Dedupe key collapsing repeated failures of the same session/item.
#[must_use]
pub fn dedupe_key_for(
    session_id: u64,
    item_title: &str,
    episode: Option<i64>,
) -> String {
    let episode = episode.map_or_else(|| "-".to_owned(), |e| e.to_string());
    format!("{session_id}|{episode}|{item_title}")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupe_key_is_session_and_item_scoped() {
        assert_eq!(
            dedupe_key_for(7, "Show S01E02", Some(2)),
            "7|2|Show S01E02"
        );
        assert_eq!(dedupe_key_for(7, "Movie", None), "7|-|Movie");
        // Same item in another session must not collapse.
        assert_ne!(
            dedupe_key_for(7, "Movie", None),
            dedupe_key_for(8, "Movie", None)
        );
    }

    #[test]
    fn new_stamps_timestamp_and_key() {
        let f = PlaybackFailure::new(
            3,
            "Ep",
            Some(5),
            "player_spawn_failed",
            "boom",
        );
        assert_eq!(f.session_id, 3);
        assert_eq!(f.episode, Some(5));
        assert_eq!(f.code, "player_spawn_failed");
        assert_eq!(f.reason, "boom");
        assert_eq!(f.dedupe_key, "3|5|Ep");
        assert!(f.timestamp_ms > 0);
    }
}
