# Privacy Policy

Kiseki runs entirely on your own device as a local bridge (`127.0.0.1:58000`). It does not include telemetry, analytics, ads, or any Kiseki-operated backend servers.

## Data Storage

- **Configuration & credentials**: Settings, Emby/Jellyfin tokens, Bangumi tokens, and Trakt OAuth tokens are stored locally in your OS application config directory (or beside the executable in portable builds) and are never uploaded to any Kiseki server.
- **Logs**: Application logs are written locally with sensitive tokens, API keys, and credentials redacted by default.

## Third-Party Services

Kiseki communicates directly from your device only with the services you choose to use:

- **Your Emby / Jellyfin server**: Playback metadata, subtitle tracks, chapters, and progress write-back.
- **Bangumi (`api.bgm.tv`) & TMDB (`api.themoviedb.org`)**: Watch-history sync and anime metadata lookup when Bangumi sync is enabled.
- **Trakt (`api.trakt.tv` / `auth.trakt.tv`)**: OAuth sign-in and one-way playback progress / watch-history scrobbling when Trakt sync is enabled.
- **GitHub (`github.com`)**: Checking for Kiseki app updates.

## Trakt Notice

Kiseki uses Trakt but is not endorsed or certified by Trakt.

## Contact

For privacy or security questions, open an issue at [PiliPili-Squad/Kiseki](https://github.com/PiliPili-Squad/Kiseki/issues).
