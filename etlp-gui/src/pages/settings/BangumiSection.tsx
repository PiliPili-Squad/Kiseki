import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "../../i18n";
import type { I18nKey } from "../../i18n";
import type { MappingJumpIntent } from "../../App";
import { useReportInterfaceBusy } from "../../hooks/useUiActivityReporter";
import {
    ConfirmModal,
    HostScopeRow,
    InputRow,
    NumberRow,
    SegmentedRow,
    ToggleRow,
} from "./rows";
import {
    DUP_THROTTLE_MAX,
    DUP_THROTTLE_MIN,
    mapBackendError,
    type ConfigDto,
    type UpdateFn,
} from "./types";

// ── Bangumi ────────────────────────────────────────────────────────────────────

// Refresh (↻) glyph for the sync tab headers; spins via the `.spin` class.
function IconRefresh({ spinning }: { spinning?: boolean }) {
    // Single circular-arrow glyph (centered in its 1024 viewBox); the `.spin`
    // class rotates it about its own center.
    return (
        <svg
            className={spinning ? "spin" : ""}
            viewBox="0 0 1024 1024"
            fill="currentColor"
            width="16"
            height="16"
        >
            <path d="M512 176a336 336 0 1 0 237.568 573.568 48 48 0 0 1 67.904 67.904 432 432 0 1 1 0-610.944c8.512 8.512 19.2 19.712 30.528 31.872V170.688a48 48 0 0 1 96 0v192a48 48 0 0 1-48 48h-192a48 48 0 0 1 0-96h83.84a1558.016 1558.016 0 0 0-38.272-40.32A334.784 334.784 0 0 0 512 176z" />
        </svg>
    );
}

/// Shared header + auth actions for the Bangumi / Trakt sync tabs.
///
/// `refreshCmd` / `testCmd` are the backend command names; the title carries a
/// refresh button that (a) demands a running service, (b) confirms, then
/// (c) spins while the refresh resolves. A separate "test" action probes
/// whether authorization currently works.
function useSyncAuth(
    refreshCmd: string,
    testCmd: string,
    addToast: (msg: string, err?: boolean) => void,
    t: ReturnType<typeof useI18n>,
    isComplete: boolean,
) {
    const [busy, setBusy] = useState(false);
    const [testing, setTesting] = useState(false);
    const [confirmRefresh, setConfirmRefresh] = useState(false);
    useReportInterfaceBusy(busy || testing);

    const onRefreshClick = async () => {
        try {
            const status = await invoke<{ running: boolean }>("get_server_status");
            if (!status.running) {
                addToast(t("sync_start_service_first"), true);
                return;
            }
            setConfirmRefresh(true);
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        }
    };

    const doRefresh = async () => {
        setConfirmRefresh(false);
        setBusy(true);
        try {
            const result = await invoke<string>(refreshCmd);
            addToast(
                result === "AUTH_OPENED"
                    ? t("sync_authorize_opened")
                    : t("sync_auth_valid"),
            );
        } catch (e) {
            addToast(mapBackendError(e, t), true);
        } finally {
            setBusy(false);
        }
    };

    const doTest = async () => {
        // Incomplete config: point the user at the missing fields before any
        // network round-trip.
        if (!isComplete) {
            addToast(t("sync_incomplete"), true);
            return;
        }
        setTesting(true);
        try {
            const ok = await invoke<boolean>(testCmd);
            // A complete config that still fails is either wrong or unauthorized;
            // steer the user to the refresh-authorization button.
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
    };

    return {
        busy,
        testing,
        confirmRefresh,
        setConfirmRefresh,
        onRefreshClick,
        doRefresh,
        doTest,
    };
}

/** Eye / eye-with-slash glyph for the masked token field. */
function EyeIcon({ open }: { open: boolean }) {
    return (
        <svg
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
        >
            <path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4S1.5 8 1.5 8z" />
            <circle cx="8" cy="8" r="1.8" />
            {open && <path d="M2.5 13.5l11-11" />}
        </svg>
    );
}

/**
 * Access Token row: password-masked mono input with an inline reveal toggle,
 * the compact `测试` authorization probe right beside it, and the refresh-auth
 * icon button that keeps the browser authorization flow one click away.
 */
function BangumiTokenRow({
    label,
    desc,
    value,
    placeholder,
    testing,
    busy,
    onCommit,
    onTest,
    onRefresh,
}: {
    label: string;
    desc?: ReactNode;
    value: string;
    placeholder?: string;
    testing: boolean;
    busy: boolean;
    onCommit: (v: string) => void;
    onTest: () => void;
    onRefresh: () => void;
}) {
    const t = useI18n();
    const [local, setLocal] = useState(value);
    const [prevValue, setPrevValue] = useState(value);
    const [reveal, setReveal] = useState(false);
    if (prevValue !== value) {
        setPrevValue(value);
        setLocal(value);
    }
    return (
        <div className="row">
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control token-control">
                <div className="token-field">
                    <input
                        className="input code token-input"
                        type={reveal ? "text" : "password"}
                        value={local}
                        placeholder={placeholder ?? ""}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => setLocal(e.target.value)}
                        onBlur={() => {
                            if (local !== value) onCommit(local);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                    />
                    <button
                        type="button"
                        className="token-reveal"
                        data-tip={t(reveal ? "field_hide" : "field_show")}
                        aria-label={t(reveal ? "field_hide" : "field_show")}
                        aria-pressed={reveal}
                        onClick={() => setReveal((v) => !v)}
                    >
                        <EyeIcon open={reveal} />
                    </button>
                </div>
                <button type="button" className="btn" disabled={testing} onClick={onTest}>
                    {testing ? t("sync_testing") : t("bgm_test_short")}
                </button>
                <span className="tip-wrap" data-tip={t("sync_refresh")}>
                    <button
                        type="button"
                        className="btn btn-icon"
                        aria-label={t("sync_refresh")}
                        disabled={busy}
                        onClick={onRefresh}
                    >
                        <IconRefresh spinning={busy} />
                    </button>
                </span>
            </div>
        </div>
    );
}

// ── Grouped Bangumi subject map ────────────────────────────────────────────────

interface GroupEntry {
    name: string;
    mappings: string[];
}

interface MapDragItem {
    group: string;
    idx: number;
    startX: number;
    startY: number;
    el: HTMLElement;
}

function mapTargetAtPoint(x: number, y: number): { group: string; idx: number } | null {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    const itemEl = el.closest<HTMLElement>("[data-map-group]");
    if (itemEl?.dataset.mapGroup != null && itemEl.dataset.mapIdx != null) {
        return { group: itemEl.dataset.mapGroup, idx: Number(itemEl.dataset.mapIdx) };
    }
    const groupEl = el.closest<HTMLElement>("[data-group-drop]");
    if (groupEl?.dataset.groupDrop) {
        return {
            group: groupEl.dataset.groupDrop,
            idx: Number(groupEl.dataset.groupCount ?? "0"),
        };
    }
    return null;
}

/** Parse `@GroupName@<dsl>` → {group, mapping}. Default group is `#`. */
function parseMappingEntry(raw: string): { group: string; mapping: string } {
    const m = /^@([^@]*)@(.+)$/.exec(raw);
    if (m) return { group: m[1] || "#", mapping: m[2] };
    return { group: "#", mapping: raw };
}

/** Encode back to storage format. Group `#` → bare mapping, others → `@Group@mapping`. */
function fmtMappingEntry(group: string, mapping: string): string {
    if (!group || group === "#") return mapping;
    return `@${group}@${mapping}`;
}

/** Build ordered `GroupEntry[]` from the flat stored array. `#` is always first. */
function parseGroups(items: string[]): GroupEntry[] {
    const map = new Map<string, string[]>();
    const order: string[] = [];
    for (const raw of items) {
        const { group, mapping } = parseMappingEntry(raw);
        if (!map.has(group)) {
            map.set(group, []);
            order.push(group);
        }
        map.get(group)!.push(mapping);
    }
    const result: GroupEntry[] = [];
    if (map.has("#")) result.push({ name: "#", mappings: map.get("#")! });
    for (const name of order) {
        if (name !== "#") result.push({ name, mappings: map.get(name)! });
    }
    return result;
}

/** Per-group add-row — owns its own input/error/checking state. */
function GroupAddRow({
    allExisting,
    onAdd,
    pendingJump,
    onConsumeJump,
}: {
    allExisting: string[];
    onAdd: (canonical: string) => void;
    pendingJump?: MappingJumpIntent | null;
    onConsumeJump?: (seq: number) => void;
}) {
    const t = useI18n();
    const [input, setInput] = useState(() => pendingJump?.prefill ?? "");
    const [error, setError] = useState<string | null>(null);
    const [checking, setChecking] = useState(false);
    const [lastJumpSeq, setLastJumpSeq] = useState<number | null>(
        () => pendingJump?.seq ?? null,
    );
    const inputRef = useRef<HTMLInputElement | null>(null);

    if (pendingJump && pendingJump.seq !== lastJumpSeq) {
        setLastJumpSeq(pendingJump.seq);
        if (pendingJump.prefill) {
            setInput(pendingJump.prefill);
            setError(null);
        }
    }

    useEffect(() => {
        if (!pendingJump) return;
        const { seq, prefill } = pendingJump;
        const rafId = requestAnimationFrame(() => {
            const el = inputRef.current;
            if (el) {
                el.focus({ preventScroll: true });
                const len = prefill ? prefill.length : el.value.length;
                el.setSelectionRange(len, len);
            }
            onConsumeJump?.(seq);
        });
        return () => cancelAnimationFrame(rafId);
    }, [pendingJump, onConsumeJump]);

    const handleAdd = async () => {
        const line = input.trim();
        if (!line) {
            setError(t("map_err_empty"));
            return;
        }
        setChecking(true);
        setError(null);
        try {
            const canonical = await invoke<string>("validate_bangumi_mapping", {
                line,
                existing: allExisting,
            });
            onAdd(canonical);
            setInput("");
        } catch (code) {
            const key = (typeof code === "string" ? code : "map_err_format") as I18nKey;
            setError(t(key));
        } finally {
            setChecking(false);
        }
    };

    return (
        <>
            <div className="map-add" style={{ marginTop: 4 }}>
                <input
                    ref={inputRef}
                    className="input code"
                    value={input}
                    placeholder={t("map_placeholder")}
                    onChange={(e) => {
                        setInput(e.target.value);
                        if (error) setError(null);
                    }}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") void handleAdd();
                    }}
                />
                <button
                    className="btn btn-primary map-check"
                    disabled={checking}
                    onClick={() => void handleAdd()}
                >
                    {t("map_check")}
                </button>
            </div>
            {error && <div className="map-error">{error}</div>}
        </>
    );
}

/** Grouped, reorderable list of provider→Bangumi subject mappings. */
function GroupedSubjectMap({
    label,
    desc,
    items,
    onUpdate,
    addToast,
    pendingMappingJump,
    onConsumeMappingJump,
}: {
    label: string;
    desc?: string;
    items: string[];
    onUpdate: (newItems: string[]) => void;
    addToast: (msg: string, err?: boolean) => void;
    pendingMappingJump?: MappingJumpIntent | null;
    onConsumeMappingJump?: (seq: number) => void;
}) {
    const t = useI18n();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const groups = useMemo(() => parseGroups(items), [items]);

    // Extra groups created by the user but not yet containing any mappings.
    const [extraGroups, setExtraGroups] = useState<string[]>([]);
    const [showNewGroup, setShowNewGroup] = useState(false);
    const [newGroupInput, setNewGroupInput] = useState("");
    const [preferImported, setPreferImported] = useState(false);
    const [exportBusy, setExportBusy] = useState(false);
    const [importBusy, setImportBusy] = useState(false);
    const [showUrlInput, setShowUrlInput] = useState(false);
    const [urlInput, setUrlInput] = useState("");
    const [urlBusy, setUrlBusy] = useState(false);
    const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() =>
        pendingMappingJump ? new Set(["#"]) : new Set(),
    );
    const [lastJumpSeq, setLastJumpSeq] = useState<number | null>(
        () => pendingMappingJump?.seq ?? null,
    );

    if (pendingMappingJump && pendingMappingJump.seq !== lastJumpSeq) {
        setLastJumpSeq(pendingMappingJump.seq);
        if (!expandedGroups.has("#")) {
            const next = new Set(expandedGroups);
            next.add("#");
            setExpandedGroups(next);
        }
    }

    useEffect(() => {
        if (!pendingMappingJump) return;
        containerRef.current?.scrollIntoView({
            behavior: "smooth",
            block: "center",
        });
    }, [pendingMappingJump]);
    const [deleteGroupTarget, setDeleteGroupTarget] = useState<string | null>(null);
    const [deleteItemTarget, setDeleteItemTarget] = useState<{
        groupName: string;
        idx: number;
    } | null>(null);

    // Briefly tracks which item was just copied (key = "group-idx").
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    // Drag-to-reorder state (within-group and cross-group).
    const [dragItem, setDragItem] = useState<MapDragItem | null>(null);
    const [overTarget, setOverTarget] = useState<{ group: string; idx: number } | null>(
        null,
    );
    const [dragDelta, setDragDelta] = useState({ x: 0, y: 0 });
    const mapDragRef = useRef<MapDragItem | null>(null);

    // All group names to render — `#` always first.
    const allGroupNames = useMemo(() => {
        const inGroups = new Set(groups.map((g) => g.name));
        const result = ["#"];
        for (const g of groups) {
            if (g.name !== "#") result.push(g.name);
        }
        for (const name of extraGroups) {
            if (!inGroups.has(name)) result.push(name);
        }
        return result;
    }, [groups, extraGroups]);

    const getGroupMappings = (name: string) =>
        groups.find((g) => g.name === name)?.mappings ?? [];

    const save = useCallback(
        (newGroups: GroupEntry[]) => {
            const flat = newGroups.flatMap(({ name, mappings }) =>
                mappings.map((m) => fmtMappingEntry(name, m)),
            );
            onUpdate(flat);
        },
        [onUpdate],
    );

    const handleRemove = (groupName: string, idx: number) => {
        setDeleteItemTarget({ groupName, idx });
    };

    const handleCopy = (text: string, key: string) => {
        void navigator.clipboard.writeText(text).then(() => {
            setCopiedKey(key);
            setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1500);
        });
    };

    const doRemoveItem = () => {
        if (!deleteItemTarget) return;
        const { groupName, idx } = deleteItemTarget;
        setDeleteItemTarget(null);
        const cur = getGroupMappings(groupName);
        const next = cur.filter((_, i) => i !== idx);
        const newGroups = groups
            .map((g) => (g.name === groupName ? { ...g, mappings: next } : g))
            .filter((g) => g.mappings.length > 0);
        save(newGroups);
        if (groupName !== "#" && next.length === 0) {
            setExtraGroups((prev) =>
                prev.includes(groupName) ? prev : [...prev, groupName],
            );
        }
    };

    // Drag start: record source group + index.
    const startMapDrag = (e: React.PointerEvent, group: string, idx: number) => {
        if (
            (e.target as HTMLElement).closest(".map-item-remove") ||
            (e.target as HTMLElement).closest(".map-item-copy")
        )
            return;
        e.preventDefault();
        const item: MapDragItem = {
            group,
            idx,
            startX: e.clientX,
            startY: e.clientY,
            el: e.currentTarget as HTMLElement,
        };
        mapDragRef.current = item;
        setDragItem(item);
        setOverTarget({ group, idx });
        setDragDelta({ x: 0, y: 0 });
    };

    // Window-level pointer listeners: active only while dragging.
    useEffect(() => {
        if (!dragItem) return;
        const onMove = (e: PointerEvent) => {
            const d = mapDragRef.current;
            if (!d) return;
            setDragDelta({ x: e.clientX - d.startX, y: e.clientY - d.startY });
            setOverTarget(mapTargetAtPoint(e.clientX, e.clientY));
        };
        const onUp = (e: PointerEvent) => {
            const d = mapDragRef.current;
            if (!d) {
                setDragItem(null);
                setOverTarget(null);
                setDragDelta({ x: 0, y: 0 });
                return;
            }
            const target = mapTargetAtPoint(e.clientX, e.clientY);
            if (target) {
                const srcMappings =
                    groups.find((g) => g.name === d.group)?.mappings ?? [];
                if (target.group === d.group && target.idx !== d.idx) {
                    // Reorder within the same group.
                    const next = [...srcMappings];
                    const [moved] = next.splice(d.idx, 1);
                    next.splice(target.idx, 0, moved);
                    save(
                        groups.map((g) =>
                            g.name === d.group ? { ...g, mappings: next } : g,
                        ),
                    );
                } else if (target.group !== d.group) {
                    // Cross-group move.
                    const dstMappings =
                        groups.find((g) => g.name === target.group)?.mappings ?? [];
                    const movedItem = srcMappings[d.idx];
                    const newSrc = srcMappings.filter((_, i) => i !== d.idx);
                    const newDst = [...dstMappings];
                    newDst.splice(Math.min(target.idx, newDst.length), 0, movedItem);

                    let newGroups = groups
                        .map((g) => {
                            if (g.name === d.group) return { ...g, mappings: newSrc };
                            if (g.name === target.group)
                                return { ...g, mappings: newDst };
                            return g;
                        })
                        .filter((g) => g.mappings.length > 0);

                    // Target was an empty extra-group: append it to the saved list.
                    if (
                        !groups.some((g) => g.name === target.group) &&
                        newDst.length > 0
                    ) {
                        newGroups = [
                            ...newGroups,
                            { name: target.group, mappings: newDst },
                        ];
                    }

                    if (d.group !== "#" && newSrc.length === 0) {
                        setExtraGroups((prev) =>
                            prev.includes(d.group) ? prev : [...prev, d.group],
                        );
                    }
                    setExtraGroups((prev) => prev.filter((n) => n !== target.group));
                    save(newGroups);
                }
            }
            mapDragRef.current = null;
            setDragItem(null);
            setOverTarget(null);
            setDragDelta({ x: 0, y: 0 });
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
    }, [dragItem, groups, save]);

    const handleAddToGroup = (groupName: string, canonical: string) => {
        const existingGroup = groups.find((g) => g.name === groupName);
        let newGroups: GroupEntry[];
        if (existingGroup) {
            newGroups = groups.map((g) =>
                g.name === groupName ? { ...g, mappings: [...g.mappings, canonical] } : g,
            );
        } else {
            // Brand-new group: append at end (parseGroups will keep # first).
            newGroups = [...groups, { name: groupName, mappings: [canonical] }];
            setExtraGroups((prev) => prev.filter((n) => n !== groupName));
        }
        save(newGroups);
    };

    const handleDeleteGroup = (groupName: string) => {
        const mappings = getGroupMappings(groupName);
        if (mappings.length === 0) {
            setExtraGroups((prev) => prev.filter((n) => n !== groupName));
        } else {
            setDeleteGroupTarget(groupName);
        }
    };

    const doDeleteGroup = () => {
        const name = deleteGroupTarget;
        setDeleteGroupTarget(null);
        if (!name) return;
        save(groups.filter((g) => g.name !== name));
    };

    const handleCreateGroup = () => {
        const name = newGroupInput.trim();
        setNewGroupInput("");
        setShowNewGroup(false);
        if (!name || name === "#") return;
        if (groups.some((g) => g.name === name) || extraGroups.includes(name)) return;
        setExtraGroups((prev) => [...prev, name]);
    };

    const handleExport = async () => {
        setExportBusy(true);
        try {
            const ok = await invoke<boolean>("export_bangumi_map");
            if (ok) addToast(t("map_export_done"));
        } catch (e) {
            addToast(String(e), true);
        } finally {
            setExportBusy(false);
        }
    };

    const handleImport = async () => {
        setImportBusy(true);
        try {
            const result = await invoke<{
                subject_map: string[];
                added: number;
                replaced: number;
            } | null>("import_bangumi_map", { preferImported });
            if (result) {
                onUpdate(result.subject_map);
                addToast(
                    t("map_import_done", {
                        added: result.added,
                        replaced: result.replaced,
                    }),
                );
            }
        } catch (e) {
            addToast(String(e), true);
        } finally {
            setImportBusy(false);
        }
    };

    const handleImportUrl = async () => {
        const trimmed = urlInput.trim();
        if (!trimmed) return;
        setUrlBusy(true);
        try {
            const result = await invoke<{
                subject_map: string[];
                added: number;
                replaced: number;
            }>("import_bangumi_map_url", { url: trimmed, preferImported });
            onUpdate(result.subject_map);
            addToast(
                t("map_import_done", {
                    added: result.added,
                    replaced: result.replaced,
                }),
            );
            setShowUrlInput(false);
            setUrlInput("");
        } catch (e) {
            addToast(String(e), true);
        } finally {
            setUrlBusy(false);
        }
    };

    return (
        <div ref={containerRef} className="row row-block">
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control map-control">
                {/* Toolbar: export / import */}
                <div className="map-toolbar">
                    <button
                        className="btn"
                        disabled={exportBusy}
                        onClick={() => void handleExport()}
                    >
                        {t("map_export")}
                    </button>
                    <button
                        className="btn"
                        disabled={importBusy}
                        onClick={() => void handleImport()}
                    >
                        {importBusy ? t("cfg_importing") : t("map_import")}
                    </button>
                    <button
                        className="btn"
                        disabled={urlBusy}
                        onClick={() => setShowUrlInput((v) => !v)}
                    >
                        {t("map_import_url")}
                    </button>
                    <label className="map-import-prefer">
                        <span className="toggle">
                            <input
                                type="checkbox"
                                checked={preferImported}
                                onChange={(e) => setPreferImported(e.target.checked)}
                            />
                            <span className="toggle-track">
                                <span className="toggle-thumb" />
                            </span>
                        </span>
                        <span className="map-import-prefer-label">
                            {t("map_import_prefer")}
                        </span>
                    </label>
                </div>

                {/* URL import row */}
                {showUrlInput && (
                    <div className="map-url-row">
                        <input
                            className="map-url-input"
                            type="url"
                            placeholder={t("map_import_url_placeholder")}
                            value={urlInput}
                            onChange={(e) => setUrlInput(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") void handleImportUrl();
                                if (e.key === "Escape") {
                                    setShowUrlInput(false);
                                    setUrlInput("");
                                }
                            }}
                            autoFocus
                        />
                        <button
                            className="btn btn-primary"
                            disabled={urlBusy || !urlInput.trim()}
                            onClick={() => void handleImportUrl()}
                        >
                            {urlBusy ? t("cfg_importing") : t("map_import_url_confirm")}
                        </button>
                    </div>
                )}

                {/* Groups */}
                <div className="map-groups">
                    {allGroupNames.map((groupName) => {
                        const mappings = getGroupMappings(groupName);
                        const isDefault = groupName === "#";
                        const isCollapsed = !expandedGroups.has(groupName);
                        const isDropActive =
                            dragItem !== null &&
                            overTarget?.group === groupName &&
                            dragItem.group !== groupName;
                        const toggleCollapse = () =>
                            setExpandedGroups((prev) => {
                                const next = new Set(prev);
                                if (next.has(groupName)) next.delete(groupName);
                                else next.add(groupName);
                                return next;
                            });
                        return (
                            <div
                                key={groupName}
                                className={`map-group${isDropActive ? " map-group-drop-active" : ""}`}
                                data-group-drop={groupName}
                                data-group-count={String(mappings.length)}
                            >
                                <div
                                    className="map-group-header map-group-header-clickable"
                                    onClick={toggleCollapse}
                                >
                                    <span className="map-group-chevron">
                                        {isCollapsed ? "▶" : "▼"}
                                    </span>
                                    <span className="map-group-name">
                                        {isDefault
                                            ? `# ${t("map_group_default_label")}`
                                            : groupName}
                                    </span>
                                    {isCollapsed && mappings.length > 0 && (
                                        <span className="map-group-count">
                                            {mappings.length}
                                        </span>
                                    )}
                                    {!isDefault && (
                                        <button
                                            className="map-group-delete"
                                            data-tip={t("map_group_delete")}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                handleDeleteGroup(groupName);
                                            }}
                                        >
                                            {t("cfg_delete")}
                                        </button>
                                    )}
                                </div>

                                {!isCollapsed && mappings.length > 0 && (
                                    <div className="map-list">
                                        {mappings.map((m, idx) => {
                                            const isDraggingThis =
                                                dragItem?.group === groupName &&
                                                dragItem?.idx === idx;
                                            const isOver =
                                                !isDraggingThis &&
                                                overTarget?.group === groupName &&
                                                overTarget?.idx === idx;
                                            return (
                                                <div
                                                    key={`${groupName}-${idx}`}
                                                    className={`map-item${isDraggingThis ? " map-item-dragging" : ""}${isOver ? " map-item-over" : ""}`}
                                                    data-map-group={groupName}
                                                    data-map-idx={String(idx)}
                                                    style={
                                                        isDraggingThis
                                                            ? {
                                                                  transform: `translate(${dragDelta.x}px,${dragDelta.y}px)`,
                                                                  pointerEvents: "none",
                                                                  position: "relative",
                                                                  zIndex: 20,
                                                              }
                                                            : undefined
                                                    }
                                                    onPointerDown={(e) =>
                                                        startMapDrag(e, groupName, idx)
                                                    }
                                                >
                                                    <span className="map-drag-handle">
                                                        ⠿
                                                    </span>
                                                    <span className="map-item-text">
                                                        {m}
                                                    </span>
                                                    <button
                                                        className="map-item-copy"
                                                        data-tip={t("map_copy")}
                                                        aria-label={t("map_copy")}
                                                        onClick={() =>
                                                            handleCopy(
                                                                m,
                                                                `${groupName}-${idx}`,
                                                            )
                                                        }
                                                    >
                                                        {copiedKey ===
                                                        `${groupName}-${idx}` ? (
                                                            "✓"
                                                        ) : (
                                                            <svg
                                                                viewBox="0 0 13 13"
                                                                fill="none"
                                                                stroke="currentColor"
                                                                strokeWidth="1.3"
                                                                strokeLinecap="round"
                                                                strokeLinejoin="round"
                                                                width="12"
                                                                height="12"
                                                            >
                                                                <rect
                                                                    x="4.5"
                                                                    y="1"
                                                                    width="7"
                                                                    height="9"
                                                                    rx="1.2"
                                                                />
                                                                <rect
                                                                    x="1.5"
                                                                    y="3"
                                                                    width="7"
                                                                    height="9"
                                                                    rx="1.2"
                                                                />
                                                            </svg>
                                                        )}
                                                    </button>
                                                    <button
                                                        className="map-item-remove"
                                                        data-tip={t("map_remove")}
                                                        aria-label={t("map_remove")}
                                                        onClick={() =>
                                                            handleRemove(groupName, idx)
                                                        }
                                                    >
                                                        ×
                                                    </button>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}

                                {!isCollapsed && (
                                    <GroupAddRow
                                        allExisting={items}
                                        onAdd={(canonical) =>
                                            handleAddToGroup(groupName, canonical)
                                        }
                                        pendingJump={
                                            isDefault ? pendingMappingJump : null
                                        }
                                        onConsumeJump={
                                            isDefault ? onConsumeMappingJump : undefined
                                        }
                                    />
                                )}
                            </div>
                        );
                    })}
                </div>

                {/* New group button / input */}
                {showNewGroup ? (
                    <div className="map-new-group-row">
                        <input
                            className="input"
                            value={newGroupInput}
                            placeholder={t("map_group_name_placeholder")}
                            autoFocus
                            onChange={(e) => setNewGroupInput(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") handleCreateGroup();
                                if (e.key === "Escape") {
                                    setNewGroupInput("");
                                    setShowNewGroup(false);
                                }
                            }}
                        />
                        <button className="btn btn-primary" onClick={handleCreateGroup}>
                            {t("map_group_add_confirm")}
                        </button>
                        <button
                            className="btn"
                            onClick={() => {
                                setNewGroupInput("");
                                setShowNewGroup(false);
                            }}
                        >
                            {t("cache_confirm_cancel")}
                        </button>
                    </div>
                ) : (
                    <button
                        className="btn"
                        style={{ alignSelf: "flex-start", marginTop: 4 }}
                        onClick={() => setShowNewGroup(true)}
                    >
                        + {t("map_group_add")}
                    </button>
                )}
            </div>

            {deleteGroupTarget && (
                <ConfirmModal
                    title={t("map_group_delete")}
                    message={t("map_group_delete_confirm", {
                        name: deleteGroupTarget,
                    })}
                    confirmLabel={t("cfg_delete")}
                    cancelLabel={t("cache_confirm_cancel")}
                    danger
                    onConfirm={doDeleteGroup}
                    onCancel={() => setDeleteGroupTarget(null)}
                />
            )}

            {deleteItemTarget && (
                <ConfirmModal
                    title={t("map_item_delete_title")}
                    message={t("map_item_delete_confirm", {
                        entry:
                            getGroupMappings(deleteItemTarget.groupName)[
                                deleteItemTarget.idx
                            ] ?? "",
                    })}
                    confirmLabel={t("cfg_delete")}
                    cancelLabel={t("cache_confirm_cancel")}
                    danger
                    onConfirm={doRemoveItem}
                    onCancel={() => setDeleteItemTarget(null)}
                />
            )}
        </div>
    );
}

// ── Bangumi ────────────────────────────────────────────────────────────────────

const BGM_TOKEN_URL = "https://next.bgm.tv/demo/access-token";
const BGM_TOKEN_URL_DISPLAY = "next.bgm.tv/demo/access-token";

function BangumiSection({
    cfg,
    update,
    addToast,
    pendingMappingJump,
    onConsumeMappingJump,
}: {
    cfg: ConfigDto;
    update: UpdateFn;
    addToast: (msg: string, err?: boolean) => void;
    pendingMappingJump?: MappingJumpIntent | null;
    onConsumeMappingJump?: (seq: number) => void;
}) {
    const t = useI18n();
    const complete =
        cfg.bangumi_access_token.trim() !== "" &&
        cfg.bangumi_username.trim() !== "" &&
        cfg.bangumi_enable_host.trim() !== "";
    const auth = useSyncAuth(
        "refresh_bangumi_auth",
        "test_bangumi_auth",
        addToast,
        t,
        complete,
    );
    // The token description carries the bgm.tv generator link; render it as a
    // real anchor so it opens in the system browser instead of the WebView.
    const tokenDesc = (() => {
        const raw = t("sys_bangumi_token_desc");
        const idx = raw.indexOf(BGM_TOKEN_URL_DISPLAY);
        if (idx === -1) return raw;
        return (
            <>
                {raw.slice(0, idx)}
                <a
                    href={BGM_TOKEN_URL}
                    onClick={(e) => {
                        e.preventDefault();
                        void openUrl(BGM_TOKEN_URL);
                    }}
                >
                    {BGM_TOKEN_URL_DISPLAY}
                </a>
                {raw.slice(idx + BGM_TOKEN_URL_DISPLAY.length)}
            </>
        );
    })();

    return (
        <>
            <div className="settings-group">
                <ToggleRow
                    label={t("sys_bangumi_enabled")}
                    desc={t("sys_bangumi_enabled_desc")}
                    checked={cfg.bangumi_enabled}
                    onChange={(v) => update("bangumi", "enabled", v)}
                />
                <InputRow
                    label={t("sys_bangumi_user")}
                    desc={t("sys_bangumi_user_desc")}
                    value={cfg.bangumi_username}
                    placeholder={t("sys_bangumi_user_placeholder")}
                    mono
                    onCommit={(v) => update("bangumi", "username", v)}
                />
                <BangumiTokenRow
                    label={t("sys_bangumi_token")}
                    desc={tokenDesc}
                    value={cfg.bangumi_access_token}
                    placeholder={t("sys_bangumi_token_placeholder")}
                    testing={auth.testing}
                    busy={auth.busy}
                    onCommit={(v) => update("bangumi", "access_token", v)}
                    onTest={() => void auth.doTest()}
                    onRefresh={() => void auth.onRefreshClick()}
                />
                <HostScopeRow
                    label={t("sync_host_scope")}
                    desc={t("sync_host_scope_desc")}
                    customLabel={t("sys_bangumi_host")}
                    customDesc={t("sys_bangumi_host_desc")}
                    rawHost={cfg.bangumi_enable_host}
                    placeholder={t("sys_bangumi_host_placeholder")}
                    onCommit={(next) => update("bangumi", "enable_host", next)}
                />
            </div>

            <div className="sec-k">{t("bgm_group_sync")}</div>
            <div className="settings-group">
                <ToggleRow
                    label={t("sys_bangumi_private")}
                    desc={t("sys_bangumi_private_desc")}
                    checked={cfg.bangumi_private}
                    onChange={(v) => update("bangumi", "private", v)}
                />
                <ToggleRow
                    label={t("bgm_auto_mark_subject_watched")}
                    desc={t("bgm_auto_mark_subject_watched_desc")}
                    checked={cfg.bangumi_auto_mark_subject_watched}
                    onChange={(v) => update("bangumi", "auto_mark_subject_watched", v)}
                />
                <ToggleRow
                    label={t("bgm_mark_watching")}
                    desc={t("bgm_mark_watching_desc")}
                    checked={cfg.bangumi_mark_watching}
                    onChange={(v) => update("bangumi", "mark_watching", v)}
                />
                <ToggleRow
                    label={t("bgm_history_follow_media_server")}
                    desc={t("bgm_history_follow_media_server_desc")}
                    checked={cfg.bangumi_history_follow_media_server}
                    onChange={(v) => update("bangumi", "history_follow_media_server", v)}
                />
                <SegmentedRow
                    label={t("bgm_date_preference")}
                    desc={t("bgm_date_preference_desc")}
                    value={cfg.bangumi_date_preference || "emby"}
                    options={[
                        { value: "emby", label: t("bgm_date_preference_emby") },
                        { value: "tmdb", label: t("bgm_date_preference_tmdb") },
                    ]}
                    onChange={(v) => update("bangumi", "date_preference", v)}
                />
                <InputRow
                    label={t("sys_bangumi_genres")}
                    desc={t("sys_bangumi_genres_desc")}
                    value={cfg.bangumi_genres}
                    placeholder={t("sys_bangumi_genres_placeholder")}
                    mono
                    onCommit={(v) => update("bangumi", "genres", v)}
                />
                <ToggleRow
                    label={t("sys_bangumi_dup")}
                    desc={t("sys_bangumi_dup_desc")}
                    checked={cfg.bangumi_allow_duplicate}
                    onChange={(v) => update("bangumi", "allow_duplicate", v)}
                />
                {cfg.bangumi_allow_duplicate && (
                    <NumberRow
                        label={t("sys_bangumi_dup_throttle")}
                        desc={t("sys_bangumi_dup_throttle_desc")}
                        value={cfg.bangumi_duplicate_throttle_secs}
                        min={DUP_THROTTLE_MIN}
                        max={DUP_THROTTLE_MAX}
                        unit="s"
                        onCommit={(v) => update("bangumi", "duplicate_throttle_secs", v)}
                        onClamp={() =>
                            addToast(t("sys_bangumi_dup_throttle_invalid"), true)
                        }
                    />
                )}
            </div>

            <div className="sec-k">{t("bgm_group_mapping")}</div>
            <div className="settings-group">
                <GroupedSubjectMap
                    label={t("sys_bangumi_map")}
                    desc={t("sys_bangumi_map_desc")}
                    items={cfg.bangumi_subject_map}
                    onUpdate={(newItems) => update("bangumi", "subject_map", newItems)}
                    addToast={addToast}
                    pendingMappingJump={pendingMappingJump}
                    onConsumeMappingJump={onConsumeMappingJump}
                />
            </div>

            <div className="sec-k">{t("sys_tmdb")}</div>
            <div className="settings-group">
                <InputRow
                    label={t("sys_tmdb_key")}
                    desc={
                        <>
                            {t("sys_tmdb_key_desc")}{" "}
                            <a
                                href={TMDB_API_URL}
                                onClick={(e) => {
                                    e.preventDefault();
                                    void openUrl(TMDB_API_URL);
                                }}
                            >
                                {t("sys_tmdb_api_link")}
                            </a>
                        </>
                    }
                    value={cfg.tmdb_api_key}
                    placeholder={`例如：${TMDB_EXAMPLE_KEY}`}
                    mono
                    onCommit={(v) => update("tmdb", "api_key", v)}
                />
            </div>

            {auth.confirmRefresh && (
                <ConfirmModal
                    title={t("sync_refresh_confirm_title")}
                    message={t("sync_refresh_confirm_message")}
                    confirmLabel={t("sync_refresh_confirm_ok")}
                    cancelLabel={t("cache_confirm_cancel")}
                    onConfirm={() => void auth.doRefresh()}
                    onCancel={() => auth.setConfirmRefresh(false)}
                />
            )}
        </>
    );
}

// ── TMDB ───────────────────────────────────────────────────────────────────────

const TMDB_API_URL = "https://www.themoviedb.org/settings/api";
const TMDB_EXAMPLE_KEY = "C2ZNPRRG8GPQXMKB9MUOHO2NWIPPLJSJ";

export default BangumiSection;
