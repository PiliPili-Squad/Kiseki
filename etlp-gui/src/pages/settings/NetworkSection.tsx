import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../../i18n";
import { NumberRow, TagListRow, ToggleRow, UnifiedProxyRow } from "./rows";
import { normalizeAllowedHost, type ConfigDto } from "./types";

// ── Secret text row ────────────────────────────────────────────────────────────

/** Password-style text row: commits on blur/Enter, empty means "not set". */
function SecretRow({
    label,
    desc,
    value,
    placeholder,
    onCommit,
}: {
    label: string;
    desc?: string;
    value: string;
    placeholder?: string;
    onCommit: (v: string) => void;
}) {
    const [local, setLocal] = useState(value);
    const [prev, setPrev] = useState(value);
    if (prev !== value) {
        setPrev(value);
        setLocal(value);
    }
    return (
        <div className="row">
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control">
                <input
                    className="input code"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={local}
                    placeholder={placeholder ?? ""}
                    onChange={(e) => setLocal(e.target.value)}
                    onBlur={() => {
                        const next = local.trim();
                        if (next !== value) onCommit(next);
                    }}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                    }}
                />
            </div>
        </div>
    );
}

// ── Network ────────────────────────────────────────────────────────────────────

function NetworkSection({
    cfg,
    update,
    onCommitUnifiedProxy,
}: {
    cfg: ConfigDto;
    update: (s: string, k: string, v: unknown) => void;
    onCommitUnifiedProxy: (value: string | null) => Promise<boolean>;
}) {
    const t = useI18n();
    return (
        <>
            <div className="settings-group-title" style={{ marginTop: 0 }}>
                {t("net_proxy_section")}
            </div>
            <div className="settings-group">
                <UnifiedProxyRow
                    proxyHttp={cfg.proxy_http}
                    proxyHttps={cfg.proxy_https}
                    onCommitUnified={onCommitUnifiedProxy}
                />
                <ToggleRow
                    label={t("net_proxy_enabled")}
                    desc={t("net_proxy_enabled_desc")}
                    checked={cfg.proxy_enabled}
                    onChange={(v) => update("dev", "proxy_enabled", v)}
                />
                <ToggleRow
                    label={t("net_skip_tls")}
                    desc={t("net_skip_tls_desc")}
                    checked={cfg.skip_certificate_verify}
                    onChange={(v) => update("dev", "skip_certificate_verify", v)}
                />
            </div>
            <div className="settings-group-title">{t("net_local_service")}</div>
            <div className="settings-group">
                <SecretRow
                    label={t("net_http_token")}
                    desc={t("net_http_token_desc")}
                    value={cfg.http_server_token ?? ""}
                    placeholder={t("net_http_token_placeholder")}
                    onCommit={(v) => update("dev", "http_server_token", v)}
                />
                <TagListRow
                    label={t("net_allowed_hosts")}
                    desc={t("net_allowed_hosts_desc")}
                    tags={cfg.allowed_hosts ?? []}
                    placeholder={t("net_allowed_hosts_placeholder")}
                    onAdd={(raw) => {
                        const host = normalizeAllowedHost(raw);
                        const current = cfg.allowed_hosts ?? [];
                        if (!host || current.includes(host)) return;
                        update("dev", "allowed_hosts", [...current, host]);
                    }}
                    onRemove={(i) =>
                        update(
                            "dev",
                            "allowed_hosts",
                            (cfg.allowed_hosts ?? []).filter((_, j) => j !== i),
                        )
                    }
                />
            </div>
            <div className="settings-group-title">{t("net_redirect")}</div>
            <div className="settings-group">
                <TagListRow
                    label={t("net_redirect_hosts")}
                    desc={t("net_redirect_hosts_desc")}
                    tags={cfg.redirect_check_host}
                    placeholder="cdn.example.com"
                    onAdd={(h) =>
                        update("dev", "redirect_check_host", [
                            ...cfg.redirect_check_host,
                            h,
                        ])
                    }
                    onRemove={(i) =>
                        update(
                            "dev",
                            "redirect_check_host",
                            cfg.redirect_check_host.filter((_, j) => j !== i),
                        )
                    }
                />
            </div>
            <DownloadSettings cfg={cfg} update={update} />
        </>
    );
}

// ── Download ───────────────────────────────────────────────────────────────────

/** Download folder + speed limit; rendered inside `网络与路径`. */
function DownloadSettings({
    cfg,
    update,
}: {
    cfg: ConfigDto;
    update: (s: string, k: string, v: unknown) => void;
}) {
    const t = useI18n();
    const [local, setLocal] = useState(cfg.download_dir);
    const [pathValid, setPathValid] = useState<boolean | null>(
        cfg.download_dir ? true : null,
    );
    const [defaultDir, setDefaultDir] = useState("");
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        void invoke<string>("default_download_dir").then(setDefaultDir);
    }, []);

    const validatePath = useCallback(async (p: string) => {
        if (!p.trim()) {
            setPathValid(null);
            return;
        }
        const exists = await invoke<boolean>("path_exists", { path: p });
        setPathValid(exists);
    }, []);

    const handleChange = (p: string) => {
        setLocal(p);
        if (debounceRef.current) clearTimeout(debounceRef.current);
        debounceRef.current = setTimeout(() => void validatePath(p), 400);
    };

    const commit = (val: string) => {
        update("gui", "download_dir", val || null);
    };

    const handlePick = async () => {
        const picked = await invoke<string | null>("pick_folder");
        if (picked) {
            setLocal(picked);
            setPathValid(true);
            commit(picked);
        }
    };

    return (
        <>
            <div className="settings-group-title">{t("net_download_section")}</div>
            <div className="settings-group">
                <div
                    className="row"
                    style={{
                        flexDirection: "column",
                        alignItems: "stretch",
                        gap: 0,
                    }}
                >
                    <div
                        style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 12,
                            minHeight: 54,
                        }}
                    >
                        <div className="row-label">
                            <div>{t("dl_folder")}</div>
                            <div className="row-desc">{t("dl_folder_desc")}</div>
                        </div>
                        <div
                            className="row-control"
                            style={{ flexShrink: 1, minWidth: 0, gap: 6 }}
                        >
                            <input
                                className={`input code${
                                    pathValid === false ? " error" : ""
                                }`}
                                style={{ flex: 1, minWidth: 140 }}
                                value={local}
                                placeholder={defaultDir || t("dl_placeholder")}
                                onChange={(e) => handleChange(e.target.value)}
                                onBlur={() => {
                                    if (local !== cfg.download_dir) commit(local);
                                }}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter")
                                        (e.target as HTMLInputElement).blur();
                                }}
                            />
                            <button
                                className="btn"
                                style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                                onClick={() => void handlePick()}
                            >
                                {t("dl_browse")}
                            </button>
                        </div>
                    </div>
                    {pathValid === false && (
                        <div
                            className="path-error-hint"
                            style={{ paddingLeft: 16, paddingBottom: 8 }}
                        >
                            {t("dl_path_error")}
                        </div>
                    )}
                </div>
                <NumberRow
                    label={t("sys_speed_limit")}
                    desc={t("sys_speed_limit_desc")}
                    value={cfg.speed_limit_mb}
                    min={0}
                    unit="MB/s"
                    onCommit={(v) => update("gui", "speed_limit_mb", v)}
                />
                <div className="settings-note">{t("sys_download_note")}</div>
            </div>
        </>
    );
}

export default NetworkSection;
