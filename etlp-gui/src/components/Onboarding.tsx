import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "../i18n";
import { KisekiStaticLogo } from "./KisekiLogo";
import { BangumiIcon, TraktIcon } from "./PlatformIcons";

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

interface TraktPendingAuth {
    user_code: string;
    verification_url: string;
    activation_url: string;
    expires_at_ms: number;
}

interface TraktAccountStatus {
    has_builtin_client_id: boolean;
    using_custom_client_id: boolean;
    has_effective_client_id: boolean;
    authorized: boolean;
    username: string | null;
    pending_auth?: TraktPendingAuth | null;
}

interface OnboardingConfigSnapshot {
    bangumi_username?: string;
    bangumi_access_token?: string;
    bangumi_enable_host?: string;
    bangumi_enabled?: boolean;
    trakt_enable_host?: string;
}

const GREASYFORK_URL = "https://greasyfork.org/zh-CN/scripts/613472-kiseki";
const USERSCRIPT_URL =
    "https://raw.githubusercontent.com/PiliPili-Squad/Kiseki/main/assets/userscripts/kiseki.user.js";
const BANGUMI_TOKEN_URL = "https://next.bgm.tv/demo/access-token";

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
    windowControls,
}: {
    addToast: (msg: string, err?: boolean) => void;
    onDone: (result?: OnboardingResult) => void;
    windowControls?: ReactNode;
}) {
    const t = useI18n();
    const [step, setStep] = useState(0);

    // ── Step 1: local player ──────────────────────────────────────────────────
    const [players, setPlayers] = useState<DetectedPlayer[]>([]);
    const [detecting, setDetecting] = useState(true);
    const [selectedPath, setSelectedPath] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    // ── Step 3: inline Bangumi + Trakt sync ───────────────────────────────────
    const [bgmOpen, setBgmOpen] = useState(false);
    const [bgmUsername, setBgmUsername] = useState("");
    const [bgmToken, setBgmToken] = useState("");
    const [bgmHostExisting, setBgmHostExisting] = useState("");
    const [bgmSaved, setBgmSaved] = useState(false);
    const [bgmSaving, setBgmSaving] = useState(false);

    const [traktStatus, setTraktStatus] = useState<TraktAccountStatus | null>(null);
    const traktHostExistingRef = useRef("");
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

    const refreshStep3State = useCallback(async () => {
        try {
            const [s, cfg] = await Promise.all([
                invoke<TraktAccountStatus>("get_trakt_account_status").catch(() => null),
                invoke<OnboardingConfigSnapshot>("get_config").catch(() => null),
            ]);
            if (s) {
                setTraktStatus(s);
                if (!traktOwnedRef.current) {
                    if (s.pending_auth) {
                        setDeviceCode(s.pending_auth.user_code);
                        setAwaitingTrakt(true);
                    } else {
                        setDeviceCode(null);
                        setAwaitingTrakt(false);
                    }
                }
            }
            if (cfg) {
                setBgmUsername((prev) => prev || cfg.bangumi_username || "");
                setBgmToken((prev) => prev || cfg.bangumi_access_token || "");
                setBgmHostExisting(cfg.bangumi_enable_host ?? "");
                traktHostExistingRef.current = cfg.trakt_enable_host ?? "";
                if (cfg.bangumi_enabled && cfg.bangumi_access_token?.trim()) {
                    setBgmSaved(true);
                }
            }
        } catch {
            /* ignore */
        }
    }, []);

    useEffect(() => {
        if (step !== 2) return;
        const init = setTimeout(() => void refreshStep3State(), 0);
        return () => clearTimeout(init);
    }, [step, refreshStep3State]);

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

    useEffect(() => {
        let cancelled = false;
        let unlisten: (() => void) | undefined;
        listen<TraktDeviceAuthStatus>("trakt-device-auth-status", (event) => {
            const payload = event.payload;
            const wasOwned = traktOwnedRef.current;
            traktOwnedRef.current = false;
            setStartingTrakt(false);
            setAwaitingTrakt(false);
            setDeviceCode(null);
            if (payload.status === "cancelled") {
                if (wasOwned) traktGenRef.current += 1;
                return;
            }
            if (!wasOwned) {
                // External login (e.g. started in Settings) finished while
                // Step 3 was mirroring its pending state: refresh status without
                // running onboarding-owned side effects or duplicate toasts.
                void refreshStep3State();
                return;
            }
            if (payload.status === "authorized") {
                // Ensure newly authorized onboarding users actually sync by
                // enabling Trakt and defaulting an empty host list to `"."`.
                void (async () => {
                    try {
                        await invoke("update_config_field", {
                            section: "trakt",
                            key: "enabled",
                            value: true,
                        });
                        if (!traktHostExistingRef.current.trim()) {
                            await invoke("update_config_field", {
                                section: "trakt",
                                key: "enable_host",
                                value: ".",
                            });
                            traktHostExistingRef.current = ".";
                        }
                    } catch {
                        /* non-fatal: token is already saved */
                    }
                    addToast(t("onboarding_sync_trakt_connected"));
                    void refreshStep3State();
                })();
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
    }, [addToast, t, refreshStep3State]);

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

    const saveBangumiInline = useCallback(async () => {
        const user = bgmUsername.trim();
        const token = bgmToken.trim();
        if (!token) {
            addToast(t("onboarding_bgm_token_required"), true);
            return;
        }
        setBgmSaving(true);
        try {
            if (user) {
                await invoke("update_config_field", {
                    section: "bangumi",
                    key: "username",
                    value: user,
                });
            }
            await invoke("update_config_field", {
                section: "bangumi",
                key: "access_token",
                value: token,
            });
            if (!bgmHostExisting.trim()) {
                await invoke("update_config_field", {
                    section: "bangumi",
                    key: "enable_host",
                    value: ".",
                });
                setBgmHostExisting(".");
            }
            await invoke("update_config_field", {
                section: "bangumi",
                key: "enabled",
                value: true,
            });
            setBgmSaved(true);
            setBgmOpen(false);
            addToast(t("onboarding_bgm_saved"));
        } catch (e) {
            addToast(String(e), true);
        } finally {
            setBgmSaving(false);
        }
    }, [bgmUsername, bgmToken, bgmHostExisting, addToast, t]);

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
            if (awaitingTrakt && traktOwnedRef.current) void cancelTrakt();
            onDone(result);
        },
        [awaitingTrakt, cancelTrakt, onDone],
    );

    const handleDragMouseDown = useCallback((event: React.MouseEvent<HTMLElement>) => {
        if (event.button !== 0 || event.detail > 1) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("button, a, input, .win-btn, .window-controls")) return;
        void getCurrentWindow().startDragging();
    }, []);

    const steps = [
        t("onboarding_step_player"),
        t("onboarding_step_userscript"),
        t("onboarding_step_sync"),
    ];

    const traktAuthorized = traktStatus?.authorized === true;

    return (
        <div className="onboarding-overlay">
            <div
                className="onboarding-topbar"
                onMouseDown={handleDragMouseDown}
                onDoubleClick={(event) => {
                    if (!windowControls) return;
                    const target = event.target as HTMLElement | null;
                    if (target?.closest("button, .win-btn, .window-controls")) return;
                    void getCurrentWindow().toggleMaximize();
                }}
            >
                <div className="onboarding-drag-spacer" />
                {windowControls}
            </div>

            <div className="onboarding-body">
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
                                                    selectedPath === p.path
                                                        ? " selected"
                                                        : ""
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
                                        <div className="onboarding-title onboarding-plat-title">
                                            <BangumiIcon size={15} />
                                            <span>{t("sub_bangumi")}</span>
                                            {bgmSaved && (
                                                <span className="onboarding-item-tag">
                                                    {t("onboarding_bgm_configured")}
                                                </span>
                                            )}
                                        </div>
                                        <div className="onboarding-desc">
                                            {t("onboarding_sync_desc")}
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        className="btn"
                                        onClick={() => setBgmOpen((v) => !v)}
                                    >
                                        {bgmOpen
                                            ? t("onboarding_bgm_collapse")
                                            : bgmSaved
                                              ? t("onboarding_bgm_edit")
                                              : t("onboarding_sync_bangumi")}
                                    </button>
                                </div>

                                {bgmOpen && (
                                    <div className="onboarding-inline-form">
                                        <div className="onboarding-inline-fields">
                                            <label className="onboarding-field">
                                                <span>{t("sys_bangumi_user")}</span>
                                                <input
                                                    className="input"
                                                    type="text"
                                                    value={bgmUsername}
                                                    placeholder={t(
                                                        "sys_bangumi_user_placeholder",
                                                    )}
                                                    onChange={(e) =>
                                                        setBgmUsername(e.target.value)
                                                    }
                                                />
                                            </label>
                                            <label className="onboarding-field">
                                                <span>{t("sys_bangumi_token")}</span>
                                                <input
                                                    className="input"
                                                    type="password"
                                                    value={bgmToken}
                                                    placeholder="Access Token"
                                                    onChange={(e) =>
                                                        setBgmToken(e.target.value)
                                                    }
                                                />
                                            </label>
                                        </div>
                                        <div className="onboarding-inline-actions">
                                            <button
                                                type="button"
                                                className="btn-text dim"
                                                onClick={() =>
                                                    void openLink(BANGUMI_TOKEN_URL)
                                                }
                                            >
                                                {t("onboarding_bgm_get_token")}
                                            </button>
                                            <button
                                                type="button"
                                                className="btn btn-ink"
                                                disabled={bgmSaving}
                                                onClick={() => void saveBangumiInline()}
                                            >
                                                {t("onboarding_bgm_save")}
                                            </button>
                                        </div>
                                    </div>
                                )}

                                <div className="onboarding-sync-row">
                                    <div className="onboarding-sync-copy">
                                        <div className="onboarding-title onboarding-plat-title">
                                            <TraktIcon size={15} />
                                            <span>{t("sub_trakt")}</span>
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
                                            <button
                                                type="button"
                                                className="btn"
                                                disabled
                                            >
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
                                    <div className="onboarding-trakt-wait-meta">
                                        <button
                                            type="button"
                                            className="btn-text dim onboarding-code"
                                            onClick={() => void copyCode()}
                                        >
                                            {t("onboarding_sync_trakt_code", {
                                                code: deviceCode,
                                            })}
                                        </button>
                                        <div className="onboarding-hint">
                                            {t("trakt_limit_hint")}
                                        </div>
                                    </div>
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
        </div>
    );
}
