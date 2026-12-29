import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "../i18n";
import { KisekiStaticLogo } from "./KisekiLogo";

/** Result handed back to `App` when the flow finishes or is skipped. */
export interface OnboardingResult {
    /** Navigate to `同步 → Bangumi` after closing the overlay. */
    openBangumi?: boolean;
}

interface DetectedPlayer {
    player_type: string;
    name: string;
    path: string;
    recommended: boolean;
}

interface TraktDeviceAuthStart {
    user_code: string;
    verification_url: string;
    activation_url: string;
    expires_in: number;
    interval: number;
}

interface TraktDeviceAuthStatus {
    status: "authorized" | "expired" | "denied" | "cancelled" | "error";
    username?: string | null;
    error?: string | null;
    invalid_client?: boolean;
}

interface TraktAccountStatus {
    has_builtin_client_id: boolean;
    using_custom_client_id: boolean;
    has_effective_client_id: boolean;
    authorized: boolean;
    username: string | null;
}

const GREASYFORK_URL = "https://greasyfork.org/zh-CN/scripts/613472-kiseki";
const USERSCRIPT_URL =
    "https://raw.githubusercontent.com/PiliPili-Squad/Kiseki/main/assets/userscripts/kiseki.user.js";

const STEP_COUNT = 3;

/** Infer the player type from a manually picked executable path. */
function inferPlayerType(path: string): string {
    const lower = path.toLowerCase();
    if (lower.includes("iina")) return "iina";
    if (lower.includes("vlc")) return "vlc";
    if (
        lower.includes("mpc-hc") ||
        lower.includes("mpc_hc") ||
        lower.includes("mpc-hc64")
    ) {
        return "mpc-hc";
    }
    if (lower.includes("potplayer")) return "potplayer";
    if (lower.includes("dandan") || lower.includes("ddplay")) return "dandanplay";
    return "mpv";
}

export default function Onboarding({
    addToast,
    onDone,
}: {
    addToast: (msg: string, err?: boolean) => void;
    onDone: (result?: OnboardingResult) => void;
}) {
    const t = useI18n();
    const [step, setStep] = useState(0);

    // ── Step 1: local player ──────────────────────────────────────────────────
    const [players, setPlayers] = useState<DetectedPlayer[]>([]);
    const [detecting, setDetecting] = useState(true);
    const [selectedPath, setSelectedPath] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    // ── Step 3: optional sync ─────────────────────────────────────────────────
    const [traktStatus, setTraktStatus] = useState<TraktAccountStatus | null>(null);
    const [deviceCode, setDeviceCode] = useState<string | null>(null);
    const [startingTrakt, setStartingTrakt] = useState(false);
    const [awaitingTrakt, setAwaitingTrakt] = useState(false);
    const traktGenRef = useRef(0);
    // Whether this overlay owns the active device-auth flow. Leaving this page
    // must not cancel a background login started elsewhere (e.g. Settings).
    const traktOwnedRef = useRef(false);

    useEffect(() => {
        let cancelled = false;
        invoke<DetectedPlayer[]>("detect_players")
            .then((list) => {
                if (!cancelled) setPlayers(Array.isArray(list) ? list : []);
            })
            .catch(() => {
                if (!cancelled) setPlayers([]);
            })
            .finally(() => {
                if (!cancelled) setDetecting(false);
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const refreshTraktStatus = useCallback(async () => {
        try {
            const s = await invoke<TraktAccountStatus>("get_trakt_account_status");
            setTraktStatus(s);
        } catch {
            /* ignore: older backend without the command */
        }
    }, []);

    useEffect(() => {
        if (step !== 2) return;
        const init = setTimeout(() => void refreshTraktStatus(), 0);
        return () => clearTimeout(init);
    }, [step, refreshTraktStatus]);

    // Cancel an in-flight device-auth poll on unmount only when this overlay
    // started it; a background login owned by Settings keeps running.
    useEffect(() => {
        return () => {
            if (!traktOwnedRef.current) return;
            traktOwnedRef.current = false;
            traktGenRef.current += 1;
            void invoke("cancel_trakt_device_auth").catch(() => {});
        };
    }, []);

    // Keep the Trakt device-auth listener active for the full mounted lifetime
    // of Onboarding so navigating back to Step 1/2 never drops completion or
    // error events and leaves the Step 3 waiting state stuck.
    useEffect(() => {
        let cancelled = false;
        let unlisten: (() => void) | undefined;
        listen<TraktDeviceAuthStatus>("trakt-device-auth-status", (event) => {
            const payload = event.payload;
            if (!traktOwnedRef.current) return;
            traktOwnedRef.current = false;
            setStartingTrakt(false);
            setAwaitingTrakt(false);
            setDeviceCode(null);
            if (payload.status === "cancelled") {
                traktGenRef.current += 1;
                return;
            }
            if (payload.status === "authorized") {
                addToast(t("onboarding_sync_trakt_connected"));
                void refreshTraktStatus();
            } else if (payload.status === "expired") {
                addToast(t("trakt_status_expired"), true);
            } else if (payload.status === "denied") {
                addToast(t("trakt_status_denied"), true);
            } else if (payload.status === "error") {
                addToast(
                    payload.invalid_client
                        ? t("trakt_invalid_client")
                        : t("trakt_status_error"),
                    true,
                );
            }
        })
            .then((fn) => {
                if (cancelled) fn();
                else unlisten = fn;
            })
            .catch(() => {});
        return () => {
            cancelled = true;
            unlisten?.();
        };
    }, [addToast, t, refreshTraktStatus]);

    const savePlayer = useCallback(
        async (playerType: string, path: string) => {
            setBusy(true);
            try {
                await invoke("update_config_field", {
                    section: "emby",
                    key: "player",
                    value: playerType,
                });
                await invoke("update_config_field", {
                    section: "dev",
                    key: "player_path",
                    value: path,
                });
                setSelectedPath(path);
                addToast(t("onboarding_player_saved"));
            } catch (e) {
                addToast(String(e), true);
            } finally {
                setBusy(false);
            }
        },
        [addToast, t],
    );

    const pickManually = useCallback(async () => {
        if (busy) return;
        try {
            const picked = await invoke<string | null>("pick_player_path");
            if (picked) {
                await savePlayer(inferPlayerType(picked), picked);
            }
        } catch (e) {
            addToast(String(e), true);
        }
    }, [busy, savePlayer, addToast]);

    const openLink = useCallback(
        async (url: string) => {
            try {
                await openUrl(url);
            } catch (e) {
                addToast(`${t("toast_open_failed")}: ${String(e)}`, true);
            }
        },
        [addToast, t],
    );

    const startTrakt = useCallback(async () => {
        if (awaitingTrakt || startingTrakt) return;
        const gen = ++traktGenRef.current;
        traktOwnedRef.current = true;
        setStartingTrakt(true);
        try {
            const start = await invoke<TraktDeviceAuthStart>("start_trakt_device_auth");
            if (gen !== traktGenRef.current) return;
            setDeviceCode(start.user_code);
            setAwaitingTrakt(true);
        } catch (e) {
            if (gen !== traktGenRef.current) return;
            traktOwnedRef.current = false;
            const msg = String(e);
            if (msg.includes("trakt_auth_cancelled")) return;
            addToast(
                msg.includes("invalid_client")
                    ? t("trakt_invalid_client")
                    : t("trakt_login_failed"),
                true,
            );
        } finally {
            if (gen === traktGenRef.current) setStartingTrakt(false);
        }
    }, [awaitingTrakt, startingTrakt, addToast, t]);

    const cancelTrakt = useCallback(async () => {
        traktGenRef.current += 1;
        traktOwnedRef.current = false;
        setStartingTrakt(false);
        setAwaitingTrakt(false);
        setDeviceCode(null);
        try {
            await invoke("cancel_trakt_device_auth");
        } catch {
            /* ignore */
        }
    }, []);

    const copyCode = useCallback(async () => {
        if (!deviceCode) return;
        try {
            await navigator.clipboard.writeText(deviceCode);
            addToast(t("trakt_code_copied"));
        } catch {
            addToast(t("trakt_status_error"), true);
        }
    }, [deviceCode, addToast, t]);

    const finish = useCallback(
        (result?: OnboardingResult) => {
            if (awaitingTrakt) void cancelTrakt();
            onDone(result);
        },
        [awaitingTrakt, cancelTrakt, onDone],
    );

    const steps = [
        t("onboarding_step_player"),
        t("onboarding_step_userscript"),
        t("onboarding_step_sync"),
    ];

    const traktAuthorized = traktStatus?.authorized === true;

    return (
        <div className="onboarding-overlay">
            <div className="onboarding-box" role="dialog" aria-modal="true">
                <div className="onboarding-head">
                    <KisekiStaticLogo size={44} />
                    <h2>{t("onboarding_title")}</h2>
                    <p>{t("onboarding_sub")}</p>
                </div>

                <div className="onboarding-steps">
                    {steps.map((label, idx) => (
                        <button
                            key={label}
                            type="button"
                            className={`onboarding-step${idx === step ? " active" : ""}${
                                idx < step ? " done" : ""
                            }`}
                            onClick={() => setStep(idx)}
                        >
                            {idx + 1} · {label}
                        </button>
                    ))}
                </div>

                <div className="onboarding-content">
                    {step === 0 && (
                        <>
                            {detecting && (
                                <div className="onboarding-pane">
                                    <div className="onboarding-hint">
                                        {t("onboarding_player_detecting")}
                                    </div>
                                </div>
                            )}
                            {!detecting && players.length === 0 && (
                                <div className="onboarding-pane">
                                    <div className="onboarding-hint">
                                        {t("onboarding_player_none")}
                                    </div>
                                </div>
                            )}
                            {!detecting && players.length > 0 && (
                                <div className="onboarding-list">
                                    {players.map((p) => (
                                        <button
                                            key={p.path}
                                            type="button"
                                            className={`onboarding-item${
                                                selectedPath === p.path ? " selected" : ""
                                            }`}
                                            disabled={busy}
                                            aria-pressed={selectedPath === p.path}
                                            onClick={() =>
                                                void savePlayer(p.player_type, p.path)
                                            }
                                        >
                                            <span className="onboarding-item-main">
                                                <span className="onboarding-item-name">
                                                    {p.name}
                                                    {p.recommended && (
                                                        <span className="onboarding-item-tag">
                                                            {t(
                                                                "onboarding_player_recommended",
                                                            )}
                                                        </span>
                                                    )}
                                                </span>
                                                <span className="onboarding-item-path">
                                                    {p.path}
                                                </span>
                                            </span>
                                            <span
                                                className="onboarding-item-side"
                                                aria-hidden="true"
                                            >
                                                {selectedPath === p.path ? "✓" : ""}
                                            </span>
                                        </button>
                                    ))}
                                </div>
                            )}
                            <div className="onboarding-manual">
                                <button
                                    type="button"
                                    className="btn-text"
                                    disabled={busy}
                                    onClick={() => void pickManually()}
                                >
                                    {t("onboarding_player_browse")}…
                                </button>
                                {selectedPath && (
                                    <span className="onboarding-hint">
                                        {t("onboarding_player_selected", {
                                            path: selectedPath,
                                        })}
                                    </span>
                                )}
                            </div>
                        </>
                    )}

                    {step === 1 && (
                        <div className="onboarding-pane">
                            <div className="onboarding-title">
                                {t("onboarding_userscript_title")}
                            </div>
                            <div className="onboarding-desc">
                                {t("onboarding_userscript_desc")}
                            </div>
                            <div className="onboarding-row">
                                <button
                                    type="button"
                                    className="btn btn-ink"
                                    onClick={() => void openLink(GREASYFORK_URL)}
                                >
                                    {t("onboarding_userscript_greasy")}
                                </button>
                                <button
                                    type="button"
                                    className="btn"
                                    onClick={() => void openLink(USERSCRIPT_URL)}
                                >
                                    {t("onboarding_userscript_direct")}
                                </button>
                            </div>
                            <div className="onboarding-hint">
                                {t("onboarding_userscript_ext")}
                            </div>
                            <div className="onboarding-hint">
                                {t("onboarding_userscript_migrate")}
                            </div>
                        </div>
                    )}

                    {step === 2 && (
                        <div className="onboarding-pane onboarding-sync-pane">
                            <div className="onboarding-sync-row">
                                <div className="onboarding-sync-copy">
                                    <div className="onboarding-title">
                                        {t("sub_bangumi")}
                                    </div>
                                    <div className="onboarding-desc">
                                        {t("onboarding_sync_desc")}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    className="btn"
                                    onClick={() => finish({ openBangumi: true })}
                                >
                                    {t("onboarding_sync_bangumi")}
                                </button>
                            </div>
                            <div className="onboarding-sync-row">
                                <div className="onboarding-sync-copy">
                                    <div className="onboarding-title">
                                        {t("sub_trakt")}
                                    </div>
                                    <div className="onboarding-desc">
                                        {traktAuthorized
                                            ? traktStatus?.username
                                                ? t("trakt_connected_user", {
                                                      username: traktStatus.username,
                                                  })
                                                : t("trakt_connected")
                                            : t("sys_trakt_connection_desc")}
                                    </div>
                                </div>
                                {traktAuthorized ? (
                                    <span className="onboarding-item-tag">
                                        {t("trakt_connected")}
                                    </span>
                                ) : awaitingTrakt ? (
                                    <div className="onboarding-row">
                                        <button type="button" className="btn" disabled>
                                            {t("onboarding_sync_trakt_waiting")}
                                        </button>
                                        <button
                                            type="button"
                                            className="btn-text"
                                            onClick={() => void cancelTrakt()}
                                        >
                                            {t("onboarding_sync_cancel")}
                                        </button>
                                    </div>
                                ) : (
                                    <button
                                        type="button"
                                        className="btn btn-ink"
                                        disabled={startingTrakt}
                                        onClick={() => void startTrakt()}
                                    >
                                        {t("onboarding_sync_trakt")}
                                    </button>
                                )}
                            </div>
                            {awaitingTrakt && deviceCode && (
                                <button
                                    type="button"
                                    className="btn-text dim onboarding-code"
                                    onClick={() => void copyCode()}
                                >
                                    {t("onboarding_sync_trakt_code", {
                                        code: deviceCode,
                                    })}
                                </button>
                            )}
                            <div className="onboarding-hint onboarding-sync-note">
                                {t("onboarding_sync_skip_note")}
                            </div>
                        </div>
                    )}
                </div>

                <div className="onboarding-foot">
                    <button
                        type="button"
                        className="btn-text dim"
                        onClick={() => finish()}
                    >
                        {t("onboarding_skip")}
                    </button>
                    <div className="onboarding-foot-right">
                        {step > 0 && (
                            <button
                                type="button"
                                className="btn"
                                onClick={() => setStep((s) => Math.max(0, s - 1))}
                            >
                                {t("onboarding_back")}
                            </button>
                        )}
                        {step < STEP_COUNT - 1 ? (
                            <button
                                type="button"
                                className="btn btn-ink"
                                onClick={() =>
                                    setStep((s) => Math.min(STEP_COUNT - 1, s + 1))
                                }
                            >
                                {t("onboarding_next")}
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="btn btn-ink"
                                onClick={() => finish()}
                            >
                                {t("onboarding_finish")}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
