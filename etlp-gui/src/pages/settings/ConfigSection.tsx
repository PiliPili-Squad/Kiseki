import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../../i18n";
import { useReportInterfaceBusy } from "../../hooks/useUiActivityReporter";
import { ButtonRow, ChevronIcon, ConfirmModal, RestoreProgressModal } from "./rows";
import {
    formatBytes,
    mapBackendError,
    mapRestoreError,
    type BackupEntry,
    type RestoreProgressState,
} from "./types";

const RESTORE_MODAL_DELAY_MS = 150;

// ── System ─────────────────────────────────────────────────────────────────────

// ── Config (config file actions + backup / restore / reset / update) ──────────────

function ConfigSection({
    addToast,
    onConfigRestored,
}: {
    addToast: (msg: string, err?: boolean) => void;
    onConfigRestored: () => Promise<void>;
}) {
    const t = useI18n();
    const [busy, setBusy] = useState(false);
    useReportInterfaceBusy(busy);
    const [backups, setBackups] = useState<BackupEntry[]>([]);
    const [expanded, setExpanded] = useState(false);
    const [restoreProgress, setRestoreProgress] = useState<RestoreProgressState | null>(
        null,
    );
    // Pending destructive actions awaiting confirmation.
    const [restoreTarget, setRestoreTarget] = useState<BackupEntry | null>(null);
    const [importPath, setImportPath] = useState<string | null>(null);
    const [deleteTarget, setDeleteTarget] = useState<BackupEntry | null>(null);
    const [confirmReset, setConfirmReset] = useState(false);
    const restoreModalTimerRef = useRef<number | null>(null);

    const clearRestoreModalTimer = useCallback(() => {
        if (restoreModalTimerRef.current !== null) {
            window.clearTimeout(restoreModalTimerRef.current);
            restoreModalTimerRef.current = null;
        }
    }, []);

    useEffect(() => clearRestoreModalTimer, [clearRestoreModalTimer]);

    const refreshBackups = useCallback(async () => {
        try {
            const list = await invoke<BackupEntry[]>("list_config_backups");
            setBackups(list);
        } catch {
            setBackups([]);
        }
    }, []);

    useEffect(() => {
        const id = setTimeout(() => void refreshBackups(), 0);
        return () => clearTimeout(id);
    }, [refreshBackups]);

    const fmtTime = (ms: number) => (ms > 0 ? new Date(ms).toLocaleString() : "—");

    const handleOpenFolder = async () => {
        try {
            await invoke("open_config_folder");
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        }
    };

    const handleEditConfig = async () => {
        try {
            await invoke("edit_config");
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        }
    };

    const handleRestart = async () => {
        setBusy(true);
        try {
            const port = await invoke<number>("restart_server");
            addToast(t("toast_restarted", { port }));
            await onConfigRestored();
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        } finally {
            setBusy(false);
        }
    };

    const handleBackup = async () => {
        setBusy(true);
        try {
            await invoke<BackupEntry>("backup_config");
            addToast(t("cfg_backup_done"));
            setExpanded(true);
            await refreshBackups();
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        } finally {
            setBusy(false);
        }
    };

    const handleImport = async () => {
        setBusy(true);
        try {
            const selected = await openDialog({
                multiple: false,
                directory: false,
                filters: [{ name: "Backup", extensions: ["zip"] }],
            });
            if (typeof selected === "string") {
                setImportPath(selected);
            }
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        } finally {
            setBusy(false);
        }
    };

    const doRestore = async (path: string) => {
        setBusy(true);
        let settled = false;
        clearRestoreModalTimer();
        restoreModalTimerRef.current = window.setTimeout(() => {
            restoreModalTimerRef.current = null;
            if (!settled) {
                setRestoreProgress({ status: "waiting" });
            }
        }, RESTORE_MODAL_DELAY_MS);

        try {
            await invoke("restore_config", { path });
        } catch (e) {
            settled = true;
            clearRestoreModalTimer();
            setRestoreProgress({
                status: "failed",
                error: mapRestoreError(e, t),
            });
            setBusy(false);
            return;
        }

        try {
            try {
                await onConfigRestored();
            } catch {
                /* restore already succeeded; reload errors are handled by caller */
            }
            settled = true;
            clearRestoreModalTimer();
            setRestoreProgress(null);
            addToast(t("cfg_restore_done"));
            await refreshBackups();
        } finally {
            settled = true;
            clearRestoreModalTimer();
            setRestoreProgress(null);
            setBusy(false);
        }
    };

    const doDelete = async (path: string) => {
        try {
            await invoke("delete_config_backup", { path });
            await refreshBackups();
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        }
    };

    const doReveal = async (path: string) => {
        try {
            await invoke("reveal_config_backup", { path });
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        }
    };

    const doReset = async () => {
        setConfirmReset(false);
        setBusy(true);
        try {
            await invoke("reset_config");
            await onConfigRestored();
            addToast(t("cfg_reset_done"));
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            {/* Config file */}
            <div className="settings-group-title" style={{ marginTop: 0 }}>
                {t("cfg_file_title")}
            </div>
            <div className="settings-group">
                <div className="row">
                    <div className="row-label">
                        <div>{t("ov_config_file")}</div>
                        <div className="row-desc">{t("ov_config_file_desc")}</div>
                    </div>
                    <div className="row-control">
                        <button className="btn" onClick={() => void handleOpenFolder()}>
                            {t("open_dir")}
                        </button>
                        <button className="btn" onClick={() => void handleEditConfig()}>
                            {t("ov_edit_config")}
                        </button>
                    </div>
                </div>
                <ButtonRow
                    label={t("ov_restart")}
                    desc={t("ov_restart_desc")}
                    button={t("ov_restart")}
                    onClick={() => void handleRestart()}
                />
            </div>

            {/* Backup & restore */}
            <div className="settings-group-title">{t("cfg_backup_title")}</div>
            <div className="settings-group">
                <ButtonRow
                    label={t("cfg_backup_now")}
                    desc={t("cfg_backup_now_desc")}
                    button={busy ? t("cfg_backup_busy") : t("cfg_backup_now")}
                    disabled={busy}
                    onClick={() => void handleBackup()}
                />
                <div
                    className="row"
                    style={{ flexDirection: "column", alignItems: "stretch" }}
                >
                    <div
                        className="row-label"
                        style={{
                            display: "flex",
                            flexDirection: "row",
                            justifyContent: "space-between",
                            alignItems: "center",
                            cursor: "pointer",
                            width: "100%",
                        }}
                        onClick={() => setExpanded((v) => !v)}
                    >
                        <div>
                            <div>{t("cfg_backup_list")}</div>
                            <div className="row-desc">
                                {t("cfg_backup_list_desc", { count: backups.length })}
                            </div>
                        </div>
                        <span className="backup-chevron">
                            <ChevronIcon open={expanded} />
                        </span>
                    </div>
                    {expanded && (
                        <div className="backup-list">
                            {backups.length === 0 && (
                                <div className="row-desc">{t("cfg_backup_empty")}</div>
                            )}
                            {backups.map((b) => (
                                <div key={b.path} className="backup-item">
                                    <div style={{ minWidth: 0 }}>
                                        <div className="code backup-item-name">
                                            {b.name}
                                        </div>
                                        <div className="row-desc">
                                            {fmtTime(b.created_ms)} ·{" "}
                                            {formatBytes(b.size)}
                                        </div>
                                    </div>
                                    <div
                                        className="row-control"
                                        style={{ flexShrink: 0 }}
                                    >
                                        <button
                                            className="btn"
                                            onClick={() => void doReveal(b.path)}
                                        >
                                            {t("cfg_view")}
                                        </button>
                                        <button
                                            className="btn"
                                            disabled={busy}
                                            onClick={() => setRestoreTarget(b)}
                                        >
                                            {t("cfg_restore")}
                                        </button>
                                        <button
                                            className="btn btn-danger"
                                            onClick={() => setDeleteTarget(b)}
                                        >
                                            {t("cfg_delete")}
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
                <ButtonRow
                    label={t("cfg_import")}
                    desc={t("cfg_import_desc")}
                    button={busy ? t("cfg_importing") : t("cfg_import")}
                    disabled={busy}
                    onClick={() => void handleImport()}
                />
            </div>

            {/* Reset */}
            <div className="settings-group-title">{t("cfg_reset_title")}</div>
            <div className="settings-group">
                <ButtonRow
                    label={t("cfg_reset")}
                    desc={t("cfg_reset_desc")}
                    button={t("cfg_reset")}
                    danger
                    onClick={() => setConfirmReset(true)}
                />
            </div>

            {restoreTarget && (
                <ConfirmModal
                    title={t("cfg_restore_confirm_title")}
                    message={t("cfg_restore_confirm_message", {
                        name: restoreTarget.name,
                    })}
                    confirmLabel={t("cfg_restore")}
                    cancelLabel={t("cache_confirm_cancel")}
                    onConfirm={() => {
                        const path = restoreTarget.path;
                        setRestoreTarget(null);
                        void doRestore(path);
                    }}
                    onCancel={() => setRestoreTarget(null)}
                />
            )}

            {importPath && (
                <ConfirmModal
                    title={t("cfg_import_confirm_title")}
                    message={t("cfg_import_confirm_message")}
                    confirmLabel={t("cfg_restore")}
                    cancelLabel={t("cache_confirm_cancel")}
                    onConfirm={() => {
                        const path = importPath;
                        setImportPath(null);
                        void doRestore(path);
                    }}
                    onCancel={() => setImportPath(null)}
                />
            )}

            {deleteTarget && (
                <ConfirmModal
                    title={t("cfg_delete_confirm_title")}
                    message={t("cfg_delete_confirm_message", {
                        name: deleteTarget.name,
                    })}
                    confirmLabel={t("cfg_delete")}
                    cancelLabel={t("cache_confirm_cancel")}
                    danger
                    onConfirm={() => {
                        const path = deleteTarget.path;
                        setDeleteTarget(null);
                        void doDelete(path);
                    }}
                    onCancel={() => setDeleteTarget(null)}
                />
            )}

            {confirmReset && (
                <ConfirmModal
                    title={t("cfg_reset_confirm_title")}
                    message={t("cfg_reset_confirm_message")}
                    confirmLabel={t("cfg_reset")}
                    cancelLabel={t("cache_confirm_cancel")}
                    danger
                    onConfirm={() => void doReset()}
                    onCancel={() => setConfirmReset(false)}
                />
            )}

            {restoreProgress && (
                <RestoreProgressModal
                    state={restoreProgress}
                    onDismiss={() => setRestoreProgress(null)}
                />
            )}
        </>
    );
}

export default ConfigSection;
