//! CLI argument parsing for the `kiseki` binary.

use clap::{Parser, Subcommand};

/// Kiseki — Emby/Jellyfin/Plex local player bridge.
#[derive(Debug, Parser)]
#[command(name = "kiseki", version, about)]
pub struct Cli {
    /// Path to the configuration directory (overrides XDG / platform default).
    #[arg(long, short = 'C', value_name = "DIR")]
    pub config_dir: Option<std::path::PathBuf>,

    /// Path to the configuration file (overrides --config-dir search).
    #[arg(long, short = 'c', value_name = "FILE")]
    pub config_file: Option<std::path::PathBuf>,

    /// Path to the data directory (overrides XDG / platform default).
    /// Stores device_id, logs, download cache, and Trakt token.
    #[arg(long, short = 'D', value_name = "DIR")]
    pub data_dir: Option<std::path::PathBuf>,

    /// HTTP listen address.
    #[arg(long, default_value = "127.0.0.1")]
    pub host: String,

    /// HTTP listen port (overrides `[server].listen_port`; defaults to 58000).
    #[arg(long, short = 'p', value_name = "PORT")]
    pub port: Option<u16>,

    #[command(subcommand)]
    pub command: Option<Commands>,
}

/// Optional subcommands for third-party service management.
#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Trigger the Trakt.tv OAuth 2.0 Device Flow and persist the token.
    TraktAuth,
    /// Mark an episode as watched on Bangumi (bgm.tv).
    BgmMarkPlayed {
        /// Bangumi subject ID (the series, e.g. `363612`).
        #[arg(long)]
        subject_id: u64,
        /// Episode sort number (1-based) to mark.
        #[arg(long)]
        ep: u32,
        /// Access token (falls back to the value in the config).
        #[arg(long)]
        token: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use clap::Parser as _;

    use super::Cli;

    #[test]
    fn port_defaults_to_none_for_config_fallback() {
        let cli = Cli::try_parse_from(["kiseki"]).expect("parse cli");
        assert_eq!(cli.port, None);
    }

    #[test]
    fn explicit_port_overrides_config() {
        let cli = Cli::try_parse_from(["kiseki", "--port", "58123"])
            .expect("parse cli");
        assert_eq!(cli.port, Some(58_123));

        let cli = Cli::try_parse_from(["kiseki", "-p", "1234"])
            .expect("parse cli short");
        assert_eq!(cli.port, Some(1234));
    }
}
