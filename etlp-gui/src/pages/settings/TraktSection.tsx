import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useI18n } from "../../i18n";
import {
    readCachedTraktUsername,
    writeCachedTraktUsername,
} from "../../traktUsernameCache";
import { ChevronIcon, HostScopeRow, InputRow, NumberRow, ToggleRow } from "./rows";
import {
    DUP_THROTTLE_MAX,
    DUP_THROTTLE_MIN,
    mapBackendError,
    type ConfigDto,
    type TraktStatus,
    type UpdateFn,
} from "./types";

// ── Trakt ──────────────────────────────────────────────────────────────────────

// ── Trakt ──────────────────────────────────────────────────────────────────────

interface TraktPendingAuth {
    user_code: string;
    verification_url: string;
    activation_url: string;
    expires_at_ms: number;
}

/** Account/credential status reported by `get_trakt_account_status`. */
interface TraktAccountStatus {
    has_builtin_client_id: boolean;
    using_custom_client_id: boolean;
    has_effective_client_id: boolean;
    authorized: boolean;
    username: string | null;
    pending_auth?: TraktPendingAuth | null;
    /** Four-state authorization; older backends omit it (`authorized` only). */
    status?: TraktStatus;
}

/** Payload returned by `start_trakt_device_auth`. */
interface TraktDeviceAuthStart {
    user_code: string;
    verification_url: string;
    activation_url: string;
    expires_in: number;
    interval: number;
}

/** Payload of the `trakt-device-auth-status` Tauri event. */
interface TraktDeviceAuthStatus {
    status: "authorized" | "expired" | "denied" | "cancelled" | "error";
    username?: string | null;
    error?: string | null;
    invalid_client?: boolean;
}

function TraktSection({
    cfg,
    update,
    refreshConfig,
    addToast,
}: {
    cfg: ConfigDto;
    update: UpdateFn;
    refreshConfig: () => Promise<void>;
    addToast: (msg: string, err?: boolean) => void;
}) {
    const t = useI18n();
    const [acct, setAcct] = useState<TraktAccountStatus | null>(null);
    const [cachedUsername, setCachedUsername] = useState<string | null>(() =>
        readCachedTraktUsername(),
    );
    const [starting, setStarting] = useState(false);
    const [awaiting, setAwaiting] = useState(false);
    const [deviceCode, setDeviceCode] = useState<string | null>(null);
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [testing, setTesting] = useState(false);
    const [switching, setSwitching] = useState(false);
    const [savingClientId, setSavingClientId] = useState(false);
    const [invalidClient, setInvalidClient] = useState(false);
    const authGenRef = useRef(0);
    const accountReqRef = useRef(0);
    const credentialBusyRef = useRef(false);
    const pendingActionRef = useRef<"login" | "switch" | null>(null);
    const lastClientIdRef = useRef(cfg.trakt_client_id);

    // A previous client_id error cannot survive an authoritative config change
    // (including a change persisted before a cleanup error was returned).
    useEffect(() => {
        if (lastClientIdRef.current === cfg.trakt_client_id) return;
        lastClientIdRef.current = cfg.trakt_client_id;
        setInvalidClient(false);
    }, [cfg.trakt_client_id]);

    // Latest `has_builtin_client_id`, readable from async handlers without
    // re-subscribing the device-auth event listener every time the account
    // status refreshes.
    const hasBuiltinRef = useRef(true);
    useEffect(() => {
        hasBuiltinRef.current = acct?.has_builtin_client_id !== false;
    }, [acct]);

    // Latest configured Client ID, readable from the device-auth event
    // listener without re-subscribing (which would briefly drop events) every
    // time the config refreshes.
    const traktClientIdRef = useRef(cfg.trakt_client_id);
    useEffect(() => {
        traktClientIdRef.current = cfg.trakt_client_id;
    }, [cfg.trakt_client_id]);

    /**
     * Wording for a rejected Client ID. Only promise the one-click switch to
     * the built-in login when this build actually ships a built-in Client ID.
     */
    const invalidClientToast = useCallback(
        () =>
            hasBuiltinRef.current
                ? t("trakt_invalid_client")
                : t("trakt_invalid_client_custom"),
        [t],
    );

    const refreshAccount = useCallback(async () => {
        const req = ++accountReqRef.current;
        try {
            const status = await invoke<TraktAccountStatus>("get_trakt_account_status");
            if (req !== accountReqRef.current) return;
            setAcct(status);
            if (status.authorized) {
                if (status.username) {
                    writeCachedTraktUsername(status.username);
                    setCachedUsername(status.username);
                }
            } else {
                writeCachedTraktUsername(null);
                setCachedUsername(null);
            }
            // Re-authorizing an already connected account keeps `authorized: true`
            // while a new device flow is active, so pending_auth restoration must
            // stay independent of `status.authorized`.
            if (status.pending_auth) {
                setAwaiting(true);
                setDeviceCode(status.pending_auth.user_code);
            } else {
                setAwaiting(false);
                setDeviceCode(null);
            }
            // No compile-time built-in Client ID: surface the manual fields.
            if (!status.has_builtin_client_id) setAdvancedOpen(true);
            // Username lookup is network-bound: populate it asynchronously so
            // it can never delay the credential row or login state.
            if (status.authorized) {
                void invoke<string | null>("fetch_trakt_username")
                    .then((username) => {
                        if (req !== accountReqRef.current || !username) return;
                        writeCachedTraktUsername(username);
                        setCachedUsername(username);
                        setAcct((prev) =>
                            prev && prev.authorized ? { ...prev, username } : prev,
                        );
                    })
                    .catch(() => {});
            }
        } catch {
            /* ignore: older backend without the command */
        }
    }, []);

    useEffect(() => {
        const init = setTimeout(() => void refreshAccount(), 0);
        return () => clearTimeout(init);
    }, [refreshAccount]);

    // Device-code flow result arrives on a Tauri event from the backend poll.
    // Leaving this page does not cancel the backend poll: the user may finish
    // browser approval after switching tabs, and returning later reflects the
    // saved account status via get_trakt_account_status.
    useEffect(() => {
        let cancelled = false;
        let unlisten: (() => void) | undefined;
        listen<TraktDeviceAuthStatus>("trakt-device-auth-status", (event) => {
            const payload = event.payload;
            authGenRef.current += 1;
            setStarting(false);
            setAwaiting(false);
            setDeviceCode(null);
            if (payload.status === "cancelled") {
                return;
            }
            if (payload.status === "authorized") {
                // Optimistically mark the account connected before the status
                // refresh so the login button never flashes back while local
                // account data is reloaded.
                accountReqRef.current += 1;
                setInvalidClient(false);
                // Authorization may belong to a different account; clear any
                // cached name when this event could not fetch the new one.
                writeCachedTraktUsername(payload.username ?? null);
                setCachedUsername(payload.username ?? null);
                const optimisticUsername = payload.username ?? null;
                setAcct((prev) => ({
                    has_builtin_client_id:
                        prev?.has_builtin_client_id ?? hasBuiltinRef.current,
                    using_custom_client_id:
                        prev?.using_custom_client_id ??
                        traktClientIdRef.current.trim() !== "",
                    has_effective_client_id: prev?.has_effective_client_id ?? true,
                    authorized: true,
                    username: optimisticUsername,
                    pending_auth: null,
                    status: "connected",
                }));
                addToast(
                    payload.username
                        ? t("trakt_connected_user", { username: payload.username })
                        : t("trakt_connected"),
                );
                void refreshAccount();
            } else if (payload.status === "expired") {
                addToast(t("trakt_status_expired"), true);
            } else if (payload.status === "denied") {
                addToast(t("trakt_status_denied"), true);
            } else if (payload.status === "error") {
                if (payload.invalid_client) {
                    setInvalidClient(true);
                    setAdvancedOpen(true);
                    addToast(invalidClientToast(), true);
                } else {
                    addToast(payload.error || t("trakt_status_error"), true);
                }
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
    }, [addToast, t, refreshAccount, invalidClientToast]);

    const startLogin = useCallback(async () => {
        if (awaiting || starting) return;
        if (switching || savingClientId || credentialBusyRef.current) {
            pendingActionRef.current = "login";
            return;
        }
        const gen = ++authGenRef.current;
        setStarting(true);
        setDeviceCode(null);
        setInvalidClient(false);
        try {
            const start = await invoke<TraktDeviceAuthStart>("start_trakt_device_auth");
            if (gen !== authGenRef.current) return;
            setDeviceCode(start.user_code);
            setAwaiting(true);
            addToast(t("trakt_login_opened"));
        } catch (e) {
            if (gen !== authGenRef.current) return;
            const msg = String(e);
            if (msg.includes("trakt_auth_cancelled")) return;
            if (msg.includes("invalid_client")) {
                setInvalidClient(true);
                setAdvancedOpen(true);
                addToast(invalidClientToast(), true);
            } else {
                addToast(`${t("trakt_login_failed")}: ${msg}`, true);
            }
        } finally {
            if (gen === authGenRef.current) setStarting(false);
        }
    }, [awaiting, starting, switching, savingClientId, addToast, t, invalidClientToast]);

    const cancelLogin = useCallback(async () => {
        authGenRef.current += 1;
        setStarting(false);
        setAwaiting(false);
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
            addToast(t("sys_trakt_setup_copy_failed"), true);
        }
    }, [deviceCode, addToast, t]);

    const switchToBuiltin = useCallback(async () => {
        if (switching || awaiting || starting) return;
        if (savingClientId || credentialBusyRef.current) {
            pendingActionRef.current = "switch";
            return;
        }
        credentialBusyRef.current = true;
        setSwitching(true);
        let succeeded = false;
        try {
            await invoke("switch_trakt_to_builtin");
            succeeded = true;
            addToast(t("trakt_switched_builtin"));
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        } finally {
            authGenRef.current += 1;
            accountReqRef.current += 1;
            setStarting(false);
            if (succeeded) {
                setAwaiting(false);
                setDeviceCode(null);
                setInvalidClient(false);
            }
            // The backend may have cleared the fields/cancelled the poll even
            // when token cleanup returned an error; resync both views.
            await Promise.all([refreshConfig(), refreshAccount()]);
            credentialBusyRef.current = false;
            setSwitching(false);
        }
    }, [
        switching,
        awaiting,
        starting,
        savingClientId,
        refreshConfig,
        addToast,
        t,
        refreshAccount,
    ]);

    const commitClientId = useCallback(
        async (v: string) => {
            if (savingClientId || switching || credentialBusyRef.current) {
                return;
            }
            credentialBusyRef.current = true;
            setSavingClientId(true);
            let saved = false;
            try {
                saved = await update("trakt", "client_id", v);
                authGenRef.current += 1;
                accountReqRef.current += 1;
                setStarting(false);
                if (saved) {
                    setAwaiting(false);
                    setDeviceCode(null);
                    setInvalidClient(false);
                }
                // Re-read both views: backend may have cleared client_secret and
                // removed the token (success), or applied config then reported a
                // cleanup failure.
                await Promise.all([refreshConfig(), refreshAccount()]);
            } finally {
                if (!saved) {
                    // Save failed (disk still holds the old Client ID): drop any
                    // Login/Switch queued while the save was in flight instead
                    // of running it against the stale ID.
                    pendingActionRef.current = null;
                }
                credentialBusyRef.current = false;
                setSavingClientId(false);
            }
        },
        [savingClientId, switching, update, refreshConfig, refreshAccount],
    );

    // If the user clicked Login / Switch while a client_id save or built-in
    // switch was still in flight, continue that action once the write settles.
    useEffect(() => {
        if (savingClientId || switching) return;
        const pending = pendingActionRef.current;
        if (!pending) return;
        pendingActionRef.current = null;
        if (pending === "login") void startLogin();
        else void switchToBuiltin();
    }, [savingClientId, switching, startLogin, switchToBuiltin]);

    const testAuth = useCallback(async () => {
        if (testing) return;
        setTesting(true);
        try {
            const ok = await invoke<boolean>("test_trakt_auth");
            addToast(ok ? t("sync_test_ok") : t("sync_test_fail"), !ok);
        } catch (e) {
            const msg = String(e);
            if (msg.includes("NOT_CONFIGURED")) {
                addToast(t("sync_incomplete"), true);
            } else {
                addToast(mapBackendError(e, t), true);
            }
        } finally {
            setTesting(false);
        }
    }, [testing, addToast, t]);

    // A bare token file is not proof of a usable authorization: prefer the
    // backend's four-state status, then fall back to the legacy `authorized`
    // flag / file presence only for older backends.
    const effectiveStatus: TraktStatus =
        acct?.status ??
        cfg.trakt_status ??
        (acct === null
            ? cfg.trakt_token_present === true || cachedUsername !== null
                ? "connected"
                : "not_connected"
            : acct.authorized
              ? "connected"
              : "not_connected");
    const needsReauth = effectiveStatus === "reauth_required";
    const connected =
        effectiveStatus === "connected" || effectiveStatus === "refresh_pending";
    const displayUsername = connected ? (acct?.username ?? cachedUsername) : null;
    const connectedLabel = displayUsername
        ? t("trakt_connected_user", { username: displayUsername })
        : t("trakt_connected");
    const statusLabel = !connected
        ? needsReauth
            ? t("trakt_state_reauth_required")
            : t("trakt_not_connected_title")
        : effectiveStatus === "refresh_pending"
          ? displayUsername
              ? `${t("trakt_state_refresh_pending")} · @${displayUsername}`
              : t("trakt_state_refresh_pending")
          : connectedLabel;
    // Derive the custom-credential row from local config immediately so it
    // never waits on the account-status command.
    const usingCustomClientId = cfg.trakt_client_id.trim() !== "";
    const waiting = starting || awaiting;

    return (
        <>
            <div className="settings-group">
                <ToggleRow
                    label={t("sys_trakt_enabled")}
                    desc={t("sys_trakt_enabled_desc")}
                    checked={cfg.trakt_enabled}
                    onChange={(v) => update("trakt", "enabled", v)}
                />
                {/* One-click Trakt connection */}
                <div className="row trakt-login-row">
                    <div className="row-label">
                        <div>{t("sys_trakt_connection")}</div>
                        <div
                            className={`row-desc${needsReauth ? " trakt-reauth-desc" : ""}`}
                        >
                            {statusLabel}
                        </div>
                    </div>
                    <div className="row-control">
                        {waiting ? (
                            <>
                                <button type="button" className="btn" disabled>
                                    {t("trakt_login_waiting")}
                                </button>
                                <button
                                    type="button"
                                    className="btn-text"
                                    disabled={switching || savingClientId}
                                    onClick={() => void cancelLogin()}
                                >
                                    {t("trakt_login_cancel")}
                                </button>
                            </>
                        ) : connected ? (
                            <>
                                <button
                                    type="button"
                                    className="btn-text"
                                    disabled={starting}
                                    onClick={() => void startLogin()}
                                >
                                    {t("trakt_reauth")}
                                </button>
                                <button
                                    type="button"
                                    className="btn-text"
                                    disabled={testing}
                                    onClick={() => void testAuth()}
                                >
                                    {testing ? t("sync_testing") : t("test_connection")}
                                </button>
                            </>
                        ) : (
                            <span
                                className="tip-wrap"
                                data-tip={
                                    needsReauth
                                        ? t("trakt_reauth_required_desc")
                                        : t("trakt_not_connected_desc")
                                }
                            >
                                <button
                                    type="button"
                                    className="btn btn-ink"
                                    disabled={starting}
                                    onClick={() => void startLogin()}
                                >
                                    {needsReauth ? t("trakt_reauth") : t("trakt_login")}
                                </button>
                            </span>
                        )}
                    </div>
                </div>
                {needsReauth && (
                    <div className="settings-note trakt-hint">
                        {t("trakt_reauth_required_desc")}
                    </div>
                )}
                {effectiveStatus === "refresh_pending" && (
                    <div className="settings-note trakt-hint">
                        {t("trakt_refresh_pending_desc")}
                    </div>
                )}

                <HostScopeRow
                    label={t("sync_host_scope")}
                    desc={t("sync_host_scope_desc")}
                    customLabel={t("sys_trakt_host")}
                    customDesc={t("sys_trakt_host_desc")}
                    rawHost={cfg.trakt_enable_host}
                    placeholder={t("sys_trakt_host_placeholder")}
                    onCommit={(next) => update("trakt", "enable_host", next)}
                />

                {awaiting && deviceCode && (
                    <div className="trakt-await-meta">
                        <button
                            type="button"
                            className="btn-text dim trakt-code-hint"
                            onClick={() => void copyCode()}
                        >
                            {t("trakt_login_code_hint", { code: deviceCode })}
                        </button>
                        <div className="settings-note trakt-limit-note">
                            {t("trakt_limit_hint")}
                        </div>
                    </div>
                )}

                {usingCustomClientId && (
                    <div className="row">
                        <div className="row-label">
                            <div>
                                {t("sys_trakt_credentials")}
                                <span className="inline-tag">
                                    {t("trakt_custom_client_tag")}
                                </span>
                            </div>
                            <div className="row-desc">
                                {t("sys_trakt_custom_client_desc")}
                            </div>
                        </div>
                        {acct?.has_builtin_client_id && (
                            <div className="row-control">
                                <button
                                    type="button"
                                    className="btn-text"
                                    disabled={switching || awaiting || starting}
                                    onClick={() => void switchToBuiltin()}
                                >
                                    {t("trakt_switch_builtin")}
                                </button>
                            </div>
                        )}
                    </div>
                )}

                {(invalidClient || acct?.has_effective_client_id === false) && (
                    <div className="settings-note trakt-hint">
                        {invalidClient
                            ? acct?.has_builtin_client_id === false
                                ? t("trakt_invalid_client_custom")
                                : t("trakt_invalid_client")
                            : t("trakt_no_client")}
                    </div>
                )}

                <ToggleRow
                    label={t("sys_trakt_dup")}
                    desc={t("sys_trakt_dup_desc")}
                    checked={cfg.trakt_allow_duplicate}
                    onChange={(v) => update("trakt", "allow_duplicate", v)}
                />
                {cfg.trakt_allow_duplicate && (
                    <NumberRow
                        label={t("sys_trakt_dup_throttle")}
                        desc={t("sys_trakt_dup_throttle_desc")}
                        value={cfg.trakt_duplicate_throttle_secs}
                        min={DUP_THROTTLE_MIN}
                        max={DUP_THROTTLE_MAX}
                        unit="s"
                        onCommit={(v) => update("trakt", "duplicate_throttle_secs", v)}
                        onClamp={() =>
                            addToast(t("sys_trakt_dup_throttle_invalid"), true)
                        }
                    />
                )}
            </div>

            {/* Advanced: custom Trakt API application */}
            <div className="settings-group">
                <div
                    className="row"
                    style={{ cursor: "pointer" }}
                    onClick={() => setAdvancedOpen((v) => !v)}
                >
                    <div className="row-label">
                        <div>{t("trakt_advanced_title")}</div>
                        <div className="row-desc">{t("trakt_advanced_desc")}</div>
                    </div>
                    <div className="row-control">
                        <ChevronIcon open={advancedOpen} />
                    </div>
                </div>
                {advancedOpen && (
                    <>
                        <InputRow
                            label={t("sys_trakt_id")}
                            desc={t("sys_trakt_id_desc")}
                            value={cfg.trakt_client_id}
                            placeholder={t("sys_trakt_id_placeholder")}
                            mono
                            disabled={savingClientId || switching}
                            onCommit={(v) => void commitClientId(v)}
                        />
                        <InputRow
                            label={t("sys_trakt_secret")}
                            desc={t("sys_trakt_secret_desc")}
                            value={cfg.trakt_client_secret}
                            placeholder={t("sys_trakt_secret_placeholder")}
                            mono
                            disabled={savingClientId || switching}
                            onCommit={(v) => update("trakt", "client_secret", v)}
                        />
                    </>
                )}
            </div>

            <div className="settings-note trakt-attribution">
                {t("trakt_attribution")}
            </div>
        </>
    );
}

export default TraktSection;
