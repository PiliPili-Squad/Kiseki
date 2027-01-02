import {
    useState,
    useEffect,
    useLayoutEffect,
    useCallback,
    useRef,
    useMemo,
} from "react";
import type { ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ACCENT_PRESETS } from "../../display";
import {
    SelectMenu,
    SegmentedControl,
    type SelectOption,
} from "../../components/SelectMenu";
import { useI18n } from "../../i18n";
import type { I18nKey } from "../../i18n";
import {
    normalizeProxyForComparison,
    normalizeProxyInput,
    resolveUnifiedProxyState,
} from "../../proxyUrl";
import {
    detectPlayerFromPath,
    normalizePlayerId,
    parseHostList,
    tagIndexAtPoint,
    TAG_ROW_PREVIEW,
    type FieldStatus,
    type RestoreProgressState,
} from "./types";

// ── Confirm modal (theme-aware) ──────────────────────────────────────────────────

export function ConfirmModal({
    title,
    message,
    confirmLabel,
    cancelLabel,
    danger,
    onConfirm,
    onCancel,
}: {
    title: string;
    message: string;
    confirmLabel: string;
    cancelLabel: string;
    danger?: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    return (
        <div className="modal-overlay" onClick={onCancel}>
            <div className="modal-card confirm-card" onClick={(e) => e.stopPropagation()}>
                <div className="confirm-title">{title}</div>
                <div className="confirm-message">{message}</div>
                <div className="confirm-actions">
                    <button className="btn" onClick={onCancel}>
                        {cancelLabel}
                    </button>
                    <button
                        className={`btn ${danger ? "btn-danger" : "btn-primary"}`}
                        onClick={onConfirm}
                    >
                        {confirmLabel}
                    </button>
                </div>
            </div>
        </div>
    );
}

export function RestoreProgressModal({
    state,
    onDismiss,
}: {
    state: RestoreProgressState;
    onDismiss: () => void;
}) {
    const t = useI18n();
    const failed = state.status === "failed";
    return (
        <div className="modal-overlay restore-progress-overlay">
            <div
                className={`modal-card restore-progress-card${
                    failed ? " restore-progress-card-error" : ""
                }`}
                onClick={(e) => e.stopPropagation()}
            >
                <div className="confirm-title">
                    {failed
                        ? t("cfg_restore_failed_title")
                        : t("cfg_restore_progress_title")}
                </div>
                <div className="confirm-message restore-progress-message">
                    {failed ? state.error : t("cfg_restore_progress_message")}
                </div>

                {failed ? (
                    <button className="btn btn-primary" onClick={onDismiss}>
                        {t("cfg_restore_error_ack")}
                    </button>
                ) : (
                    <div className="restore-progress-body">
                        <span className="update-progress-label">
                            {t("cfg_restore_progress_waiting")}
                        </span>
                        <div className="update-progress-track indeterminate">
                            <div className="update-progress-fill" />
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

// ── Row components ─────────────────────────────────────────────────────────────

export function ToggleRow({
    label,
    desc,
    checked,
    disabled,
    onChange,
}: {
    label: string;
    desc?: string;
    checked: boolean;
    disabled?: boolean;
    onChange: (v: boolean) => void;
}) {
    return (
        <div className={`row${disabled ? " row-disabled" : ""}`}>
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control">
                <label className="toggle">
                    <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled}
                        onChange={(e) => onChange(e.target.checked)}
                    />
                    <span className="toggle-track">
                        <span className="toggle-thumb" />
                    </span>
                </label>
            </div>
        </div>
    );
}

export function ButtonRow({
    label,
    desc,
    button,
    danger,
    disabled,
    onClick,
}: {
    label: string;
    desc?: string;
    button: string;
    danger?: boolean;
    disabled?: boolean;
    onClick: () => void;
}) {
    return (
        <div className="row">
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control">
                <button
                    className={`btn ${danger ? "btn-danger" : "btn-primary"}`}
                    onClick={onClick}
                    disabled={disabled}
                >
                    {button}
                </button>
            </div>
        </div>
    );
}

export function InputRow({
    label,
    desc,
    value,
    placeholder,
    mono,
    disabled,
    onCommit,
}: {
    label: string;
    desc?: ReactNode;
    value: string;
    placeholder?: string;
    mono?: boolean;
    disabled?: boolean;
    onCommit: (v: string) => void;
}) {
    const [local, setLocal] = useState(value);
    const [prevStrValue, setPrevStrValue] = useState(value);
    if (prevStrValue !== value) {
        setPrevStrValue(value);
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
                    className={`input${mono ? " code" : ""}`}
                    value={local}
                    placeholder={placeholder ?? ""}
                    disabled={disabled}
                    onChange={(e) => setLocal(e.target.value)}
                    onBlur={() => {
                        if (local !== value) onCommit(local);
                    }}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                    }}
                />
            </div>
        </div>
    );
}

export function NumberRow({
    label,
    desc,
    value,
    min,
    max,
    unit,
    disabled,
    onCommit,
    onClamp,
}: {
    label: string;
    desc?: string;
    value: number;
    min?: number;
    max?: number;
    unit?: string | ((count: number) => string);
    disabled?: boolean;
    onCommit: (v: number) => void;
    /** Called when out-of-range input is corrected, so the caller can warn. */
    onClamp?: (bound: "min" | "max") => void;
}) {
    const [local, setLocal] = useState(String(value));
    const [prevNumValue, setPrevNumValue] = useState(value);
    if (prevNumValue !== value) {
        setPrevNumValue(value);
        setLocal(String(value));
    }
    const shownCount = Number.isFinite(parseInt(local, 10)) ? parseInt(local, 10) : value;
    const unitText = typeof unit === "function" ? unit(shownCount) : unit;
    return (
        <div className={`row${disabled ? " row-disabled" : ""}`}>
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control">
                <div className={`num-input-wrap${unitText ? " has-unit" : ""}`}>
                    <input
                        className="input narrow num-input"
                        type="number"
                        value={local}
                        min={min}
                        max={max}
                        disabled={disabled}
                        onChange={(e) => setLocal(e.target.value)}
                        onBlur={() => {
                            let n = parseInt(local, 10);
                            if (isNaN(n)) {
                                setLocal(String(value));
                                return;
                            }
                            if (min !== undefined && n < min) {
                                n = min;
                                onClamp?.("min");
                            } else if (max !== undefined && n > max) {
                                n = max;
                                onClamp?.("max");
                            }
                            setLocal(String(n));
                            if (n !== value) onCommit(n);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                    />
                    {unitText && <span className="num-unit">{unitText}</span>}
                </div>
            </div>
        </div>
    );
}

export function SelectRow({
    label,
    desc,
    value,
    options,
    minWidth,
    onChange,
}: {
    label: string;
    desc?: string;
    value: string;
    options: readonly SelectOption<string>[];
    minWidth?: number;
    onChange: (v: string) => void;
}) {
    return (
        <div className="row">
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control">
                <SelectMenu
                    value={value}
                    options={options}
                    ariaLabel={label}
                    minWidth={minWidth}
                    onChange={onChange}
                />
            </div>
        </div>
    );
}

export function SegmentedRow({
    label,
    desc,
    value,
    options,
    disabled,
    highlighted,
    rowRef,
    onChange,
}: {
    label: string;
    desc?: string;
    value: string;
    options: { value: string; label: string }[];
    disabled?: boolean;
    highlighted?: boolean;
    rowRef?: React.Ref<HTMLDivElement>;
    onChange: (v: string) => void;
}) {
    return (
        <div
            ref={rowRef}
            className={`row${disabled ? " row-disabled" : ""}${highlighted ? " is-highlight" : ""}`}
        >
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <div className="row-control">
                <SegmentedControl
                    value={value}
                    options={options}
                    disabled={disabled}
                    ariaLabel={label}
                    onChange={onChange}
                />
            </div>
        </div>
    );
}

/**
 * Modern server-scope control replacing legacy `.` wildcard tag chips.
 * Stores `"."` in `config.toml` for "All servers" and a comma-separated host
 * list (or explicit `""`) for "Specific domains", 100% backwards-compatible.
 */
export function HostScopeRow({
    label,
    desc,
    customLabel,
    customDesc,
    rawHost,
    placeholder,
    onCommit,
}: {
    label: string;
    desc?: string;
    customLabel: string;
    customDesc?: string;
    rawHost: string;
    placeholder?: string;
    onCommit: (nextRaw: string) => Promise<boolean>;
}) {
    const t = useI18n();
    const [pendingCustom, setPendingCustom] = useState(false);
    const [optimisticRaw, setOptimisticRaw] = useState<string | null>(null);
    const effectiveRaw = optimisticRaw ?? rawHost;
    const parsed = parseHostList(effectiveRaw);
    // A standalone "." token anywhere in the list means "all servers" on the
    // backend; never render the wildcard as a domain tag or treat mixed lists
    // as custom-only.
    const isAllInConfig = parsed.includes(".");
    const customHosts = parsed.filter((host) => host !== ".");
    const persistedParsed = parseHostList(rawHost);
    const persistedIsAll = persistedParsed.includes(".");
    const persistedCustomKey = persistedParsed.filter((host) => host !== ".").join(", ");
    const showCustom = !isAllInConfig || pendingCustom;
    const savedCustomRef = useRef<string>(persistedCustomKey);
    const commitSeqRef = useRef(0);
    const commitQueueRef = useRef<Promise<void>>(Promise.resolve());

    useEffect(() => {
        if (!persistedIsAll) {
            savedCustomRef.current = persistedCustomKey;
        }
    }, [persistedIsAll, persistedCustomKey]);

    const commit = useCallback(
        async (nextRaw: string, keepCustomOnFailure = false) => {
            const seq = ++commitSeqRef.current;
            setOptimisticRaw(nextRaw);
            const run = async () => {
                const ok = await onCommit(nextRaw).catch(() => false);
                // Only the newest queued write may update the saved switch-back
                // target or clear the optimistic state; an older commit's
                // rawHost prop update must not flash over a newer selection.
                if (seq !== commitSeqRef.current) return;
                if (!ok) {
                    setOptimisticRaw(null);
                    if (keepCustomOnFailure) setPendingCustom(true);
                    return;
                }
                const parsedNext = parseHostList(nextRaw);
                if (parsedNext.includes(".")) {
                    // A wildcard list means "all servers"; remember only its
                    // custom hosts as the one-click switch-back target. Storing
                    // a mixed list such as "a.com, ." would keep `isAllInConfig`
                    // true forever and make "Specific domains" unreachable.
                    const customPart = parsedNext.filter((host) => host !== ".");
                    if (customPart.length > 0) {
                        savedCustomRef.current = customPart.join(", ");
                    }
                } else {
                    savedCustomRef.current = nextRaw;
                }
                setOptimisticRaw(null);
            };
            const queued = commitQueueRef.current.catch(() => {}).then(run);
            commitQueueRef.current = queued.catch(() => {});
            await queued;
        },
        [onCommit],
    );

    return (
        <>
            <SegmentedRow
                label={label}
                desc={desc}
                value={showCustom ? "custom" : "all"}
                options={[
                    { value: "all", label: t("sync_host_scope_all") },
                    { value: "custom", label: t("sync_host_scope_custom") },
                ]}
                onChange={(mode) => {
                    if (mode === "all") {
                        setPendingCustom(false);
                        if (!isAllInConfig) void commit(".");
                    } else if (!isAllInConfig) {
                        setPendingCustom(false);
                    } else if (savedCustomRef.current.trim()) {
                        void commit(savedCustomRef.current);
                    } else {
                        // Reveal the domain editor without immediately writing
                        // `enable_host = ""` (which would silently disable sync
                        // before the user adds their first domain).
                        setPendingCustom(true);
                    }
                }}
            />
            {showCustom && (
                <TagListRow
                    label={customLabel}
                    desc={customDesc}
                    tags={customHosts}
                    placeholder={placeholder}
                    onAdd={(tag) => {
                        const clean = tag.trim();
                        if (!clean) return;
                        // Reject any input containing a standalone `.`
                        // wildcard (including pasted comma lists such as
                        // "a.com, .") and add the remaining parsed hosts.
                        const tokens = parseHostList(clean);
                        if (tokens.length === 0 || tokens.includes(".")) return;
                        const additions = tokens.filter(
                            (host) => !customHosts.includes(host),
                        );
                        if (additions.length === 0) return;
                        const next = [...customHosts, ...additions].join(", ");
                        setPendingCustom(false);
                        void commit(next, true);
                    }}
                    onRemove={(i) => {
                        const next = customHosts.filter((_, j) => j !== i).join(", ");
                        setPendingCustom(false);
                        void commit(next);
                    }}
                />
            )}
        </>
    );
}

// ── Proxy row ─────────────────────────────────────────────────────────────────

export function UnifiedProxyRow({
    proxyHttp,
    proxyHttps,
    onCommitUnified,
}: {
    proxyHttp: string;
    proxyHttps: string;
    onCommitUnified: (value: string | null) => Promise<boolean>;
}) {
    const t = useI18n();
    const resolved = useMemo(
        () => resolveUnifiedProxyState(proxyHttp, proxyHttps),
        [proxyHttp, proxyHttps],
    );
    const [prevDisplay, setPrevDisplay] = useState(resolved.displayValue);
    const [draft, setDraft] = useState(resolved.displayValue);
    const [errorText, setErrorText] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    if (prevDisplay !== resolved.displayValue) {
        setPrevDisplay(resolved.displayValue);
        setDraft(resolved.displayValue);
        setErrorText(null);
    }

    const commitDraft = async (raw: string, explicit: boolean) => {
        if (saving) return;
        const result = normalizeProxyInput(raw);
        if (!result.ok) {
            setErrorText(
                result.reason === "unsupported_scheme"
                    ? t("net_proxy_err_scheme", { scheme: result.scheme })
                    : t("net_proxy_err_invalid"),
            );
            return;
        }
        setErrorText(null);
        const nextNorm = normalizeProxyForComparison(result.value);
        const currentNorm = normalizeProxyForComparison(resolved.displayValue);
        if (!explicit && !resolved.isLegacySplit && nextNorm === currentNorm) {
            setDraft(result.value ?? "");
            return;
        }
        setSaving(true);
        try {
            const ok = await onCommitUnified(result.value);
            if (ok) {
                setDraft(result.value ?? "");
                setErrorText(null);
            } else {
                setDraft(resolved.displayValue);
                setErrorText(null);
            }
        } finally {
            setSaving(false);
        }
    };

    const draftNormalized = normalizeProxyInput(draft);
    const showHttpsNotice = !errorText && draftNormalized.ok && draftNormalized.isHttps;

    return (
        <div className="row row-proxy-unified">
            <div className="row-label">
                <div>{t("net_proxy_address")}</div>
                <div className="row-desc">{t("net_proxy_address_desc")}</div>
                {errorText && (
                    <div className="proxy-inline-msg is-error" role="alert">
                        {errorText}
                    </div>
                )}
                {!errorText && resolved.isLegacySplit && (
                    <div className="proxy-inline-msg is-warn">
                        <span>{t("net_proxy_legacy_split_notice")}</span>
                        <button
                            type="button"
                            className="btn-text proxy-unify-btn"
                            disabled={saving}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void commitDraft(draft, true)}
                        >
                            {t("net_proxy_unify_save")}
                        </button>
                    </div>
                )}
                {showHttpsNotice && (
                    <div className="proxy-inline-msg is-note">
                        {t("net_proxy_https_notice")}
                    </div>
                )}
            </div>
            <div className="row-control">
                <input
                    className={`input code proxy-address-input${errorText ? " is-invalid" : ""}`}
                    value={draft}
                    disabled={saving}
                    placeholder="http://127.0.0.1:7890"
                    aria-label={t("net_proxy_address")}
                    aria-invalid={errorText ? true : undefined}
                    onChange={(e) => {
                        setDraft(e.target.value);
                        if (errorText) setErrorText(null);
                    }}
                    onBlur={() => {
                        // Simple focus + blur without editing must never overwrite
                        // a legacy split configuration.
                        if (draft.trim() === resolved.displayValue.trim()) {
                            if (errorText) setErrorText(null);
                            return;
                        }
                        void commitDraft(draft, false);
                    }}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") {
                            e.preventDefault();
                            void commitDraft(draft, true);
                        }
                    }}
                />
            </div>
        </div>
    );
}

export function TagListRow({
    label,
    desc,
    tags,
    placeholder,
    onAdd,
    onRemove,
    onReorder,
}: {
    label: string;
    desc?: string;
    tags: string[];
    placeholder?: string;
    onAdd: (tag: string) => void;
    onRemove: (index: number) => void;
    onReorder?: (from: number, to: number) => void;
}) {
    const t = useI18n();
    const [input, setInput] = useState("");
    // Long lists show a handful of preview chips on the row and unfold the full
    // drag-to-reorder list in a drawer; short lists just swap "+" for an input.
    const [expanded, setExpanded] = useState(false);
    const [adding, setAdding] = useState(false);
    // Pointer-driven reordering instead of HTML5 drag-and-drop: Tauri's WebView
    // intercepts native drag-and-drop at the OS level, so `dragstart`/`drop`
    // never reach the document. The dragged tag follows the cursor live and
    // the order commits on release.
    const [dragIndex, setDragIndex] = useState<number | null>(null);
    const [overIndex, setOverIndex] = useState<number | null>(null);
    const [dragDelta, setDragDelta] = useState({ x: 0, y: 0 });
    // Drag-to-reorder is opt-in: only ordered priority lists pass onReorder.
    const reorderable = Boolean(onReorder);
    const collapsible = tags.length > TAG_ROW_PREVIEW;
    const drawerOpen = collapsible && expanded;
    // A list that grew past the preview threshold while the inline field was
    // open switches to the drawer mode, so drop the stale inline-add state.
    if (collapsible && adding) setAdding(false);
    const handleAdd = () => {
        const tag = input.trim();
        if (tag && !tags.includes(tag)) {
            onAdd(tag);
            setInput("");
        }
    };

    const listRef = useRef<HTMLDivElement>(null);
    const prevRects = useRef<Map<string, DOMRect>>(new Map());
    // Live state of an in-flight drag, read by the window listeners.
    const dragRef = useRef<{
        key: string;
        startX: number;
        startY: number;
        el: HTMLElement;
    } | null>(null);

    const startDrag = (e: React.PointerEvent, i: number) => {
        // Let the remove button keep its click.
        if ((e.target as HTMLElement).closest(".tag-remove")) return;
        e.preventDefault();
        dragRef.current = {
            key: tags[i],
            startX: e.clientX,
            startY: e.clientY,
            el: e.currentTarget as HTMLElement,
        };
        setDragIndex(i);
        setOverIndex(i);
        setDragDelta({ x: 0, y: 0 });
    };

    // While a drag is active, track the pointer on the window so it keeps
    // working past the tag's bounds and in both directions.
    useEffect(() => {
        if (dragIndex === null) return;
        const onMove = (e: PointerEvent) => {
            const d = dragRef.current;
            if (!d) return;
            setDragDelta({ x: e.clientX - d.startX, y: e.clientY - d.startY });
            setOverIndex(tagIndexAtPoint(e.clientX, e.clientY));
        };
        const onUp = (e: PointerEvent) => {
            const d = dragRef.current;
            const target = tagIndexAtPoint(e.clientX, e.clientY);
            // Seed the FLIP with the release position so the tag settles from
            // where it was dropped instead of snapping back to its old slot.
            if (d) prevRects.current.set(d.key, d.el.getBoundingClientRect());
            if (target !== null && target !== dragIndex) {
                onReorder?.(dragIndex, target);
            }
            dragRef.current = null;
            setDragIndex(null);
            setOverIndex(null);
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
    }, [dragIndex, onReorder]);

    // FLIP animation: when the order changes, slide each tag from its previous
    // position to its new one so a dropped tag visibly pushes the others aside
    // instead of snapping. Keyed by tag text since React reuses the DOM node
    // across reorders.
    useLayoutEffect(() => {
        const list = listRef.current;
        if (!list) return;
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const nodes = Array.from(list.querySelectorAll<HTMLElement>("[data-tag-key]"));
        for (const node of nodes) {
            const key = node.dataset.tagKey;
            if (!key) continue;
            const next = node.getBoundingClientRect();
            const prev = prevRects.current.get(key);
            prevRects.current.set(key, next);
            if (reduce || !prev) continue;
            const dx = prev.left - next.left;
            const dy = prev.top - next.top;
            if (dx === 0 && dy === 0) continue;
            // Invert to the old spot, then play back to the new one next frame.
            node.style.transition = "none";
            node.style.transform = `translate(${dx}px, ${dy}px)`;
            requestAnimationFrame(() => {
                node.style.transition = "transform 0.22s cubic-bezier(0.2, 0, 0, 1)";
                node.style.transform = "";
            });
        }
    }, [tags]);

    // One chip renderer for both the inline preview and the drawer list; only
    // drawer chips carry the drag hit-testing data attributes.
    const renderChip = (tag: string, i: number, draggable: boolean) => {
        const dragging = draggable && dragIndex === i;
        const over =
            draggable && dragIndex !== null && dragIndex !== i && overIndex === i;
        return (
            <span
                key={tag}
                data-tag-index={draggable ? i : undefined}
                data-tag-key={draggable ? tag : undefined}
                className={`tag${draggable && reorderable ? " tag-draggable" : ""}${
                    dragging ? " tag-dragging" : ""
                }${over ? " tag-over" : ""}`}
                style={
                    dragging
                        ? {
                              transform: `translate(${dragDelta.x}px, ${dragDelta.y}px)`,
                              pointerEvents: "none",
                              position: "relative",
                              zIndex: 20,
                          }
                        : undefined
                }
                onPointerDown={
                    draggable && reorderable ? (e) => startDrag(e, i) : undefined
                }
            >
                {tag}
                <button
                    type="button"
                    className="tag-remove"
                    data-tip={t("map_remove")}
                    aria-label={`${t("map_remove")} ${tag}`}
                    onClick={() => onRemove(i)}
                >
                    ×
                </button>
            </span>
        );
    };

    const collapse = () => {
        setExpanded(false);
        setInput("");
    };

    return (
        <>
            <div className={`row tag-row${drawerOpen ? " tag-row-open" : ""}`}>
                <div className="row-label">
                    <div>{label}</div>
                    {desc && <div className="row-desc">{desc}</div>}
                </div>
                <div
                    className={`row-control tag-row-control${
                        !collapsible && dragIndex !== null ? " dragging" : ""
                    }`}
                    ref={!collapsible ? listRef : undefined}
                >
                    {collapsible ? (
                        <>
                            {!drawerOpen &&
                                tags
                                    .slice(0, TAG_ROW_PREVIEW)
                                    .map((tag, i) => renderChip(tag, i, false))}
                            <button
                                type="button"
                                className="tag-toggle"
                                aria-expanded={drawerOpen}
                                onClick={() =>
                                    drawerOpen ? collapse() : setExpanded(true)
                                }
                            >
                                {drawerOpen
                                    ? t("tag_collapse")
                                    : t("tag_expand_more", {
                                          count: tags.length - TAG_ROW_PREVIEW,
                                      })}
                            </button>
                        </>
                    ) : (
                        <>
                            {tags.map((tag, i) => renderChip(tag, i, reorderable))}
                            {adding ? (
                                <input
                                    className="tag-inline-input"
                                    value={input}
                                    placeholder={placeholder ?? t("add_placeholder")}
                                    autoFocus
                                    onChange={(e) => setInput(e.target.value)}
                                    onBlur={() => {
                                        if (!input.trim()) {
                                            setInput("");
                                            setAdding(false);
                                        }
                                    }}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter") handleAdd();
                                        else if (e.key === "Escape") {
                                            setInput("");
                                            setAdding(false);
                                        }
                                    }}
                                />
                            ) : (
                                <button
                                    type="button"
                                    className="tag-add-btn"
                                    data-tip={t("add")}
                                    aria-label={t("add")}
                                    onClick={() => setAdding(true)}
                                >
                                    +
                                </button>
                            )}
                        </>
                    )}
                </div>
            </div>
            {drawerOpen && (
                <div className="tag-drawer">
                    <div
                        className={`tag-list${dragIndex !== null ? " dragging" : ""}`}
                        ref={listRef}
                    >
                        {tags.map((tag, i) => renderChip(tag, i, true))}
                    </div>
                    <div className="tag-drawer-footer">
                        <div className="tag-add-row">
                            <input
                                className="tag-input"
                                value={input}
                                placeholder={placeholder ?? t("add_placeholder")}
                                onChange={(e) => setInput(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter") handleAdd();
                                    else if (e.key === "Escape") collapse();
                                }}
                            />
                            <button type="button" className="btn" onClick={handleAdd}>
                                {t("add")}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}

export function TextareaRow({
    label,
    desc,
    value,
    placeholder,
    collapsible = false,
    onCommit,
    validate,
}: {
    label: string;
    desc?: string;
    value: string;
    placeholder?: string;
    collapsible?: boolean;
    onCommit: (v: string) => void;
    /** Optional async validator; returns a status to show, or null to clear. */
    validate?: (v: string) => Promise<FieldStatus | null>;
}) {
    const t = useI18n();
    const [local, setLocal] = useState(value);
    const [prevTextValue, setPrevTextValue] = useState(value);
    const [status, setStatus] = useState<FieldStatus | null>(null);
    const [open, setOpen] = useState(!collapsible);
    if (prevTextValue !== value) {
        setPrevTextValue(value);
        setLocal(value);
    }

    // Debounce validation so it runs as the user pauses, not on every keystroke.
    useEffect(() => {
        if (!validate) return;
        let cancelled = false;
        const handle = setTimeout(() => {
            void validate(local).then((s) => {
                if (!cancelled) setStatus(s);
            });
        }, 300);
        return () => {
            cancelled = true;
            clearTimeout(handle);
        };
    }, [local, validate]);

    if (collapsible) {
        const hasPattern = local.trim().length > 0;
        const dotClass = !hasPattern
            ? "empty"
            : status === null
              ? "empty"
              : status.ok
                ? "ok"
                : "err";
        const summaryText = !hasPattern
            ? t("vp_filter_empty")
            : status
              ? status.text
              : t("vp_filter_checking");
        return (
            <div className="regex-collapse-row">
                <div className="row">
                    <div className="row-label">
                        <div>{label}</div>
                        {desc && <div className="row-desc">{desc}</div>}
                    </div>
                    <div className="row-control">
                        <span
                            className={`regex-status-pill ${dotClass}`}
                            data-tip={summaryText}
                        >
                            <span className="regex-status-dot" aria-hidden="true" />
                            <span>{summaryText}</span>
                        </span>
                        <button
                            type="button"
                            className="btn"
                            aria-expanded={open}
                            onClick={() => setOpen((v) => !v)}
                        >
                            {open ? t("tag_collapse") : t("vp_filter_edit")}
                        </button>
                    </div>
                </div>
                {open && (
                    <div className="regex-editor-drawer">
                        <textarea
                            className="regex-textarea"
                            value={local}
                            placeholder={placeholder}
                            onChange={(e) => setLocal(e.target.value)}
                            onBlur={() => {
                                if (local !== value) onCommit(local);
                            }}
                        />
                    </div>
                )}
            </div>
        );
    }

    return (
        <div
            className="row"
            style={{ flexDirection: "column", alignItems: "flex-start", gap: 10 }}
        >
            <div className="row-label">
                <div>{label}</div>
                {desc && <div className="row-desc">{desc}</div>}
            </div>
            <textarea
                className="regex-textarea"
                value={local}
                placeholder={placeholder}
                onChange={(e) => setLocal(e.target.value)}
                onBlur={() => {
                    if (local !== value) onCommit(local);
                }}
            />
            {status && (
                <div className={`field-status${status.ok ? " ok" : " err"}`}>
                    {status.text}
                </div>
            )}
        </div>
    );
}

// ── Player path row ────────────────────────────────────────────────────────────

export function PlayerPathRow({
    value,
    selectedPlayer,
    playerLabels,
    onCommit,
}: {
    value: string;
    selectedPlayer?: string;
    playerLabels?: Record<string, string>;
    onCommit: (v: string) => void;
}) {
    const t = useI18n();
    const [local, setLocal] = useState(value);
    const [pathValid, setPathValid] = useState<boolean | null>(null);
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [prevPathValue, setPrevPathValue] = useState(value);
    if (prevPathValue !== value) {
        setPrevPathValue(value);
        setLocal(value);
    }

    const trimmedLocal = local.trim();
    const detectedPlayer = trimmedLocal ? detectPlayerFromPath(trimmedLocal) : null;
    const normalizedSelected = normalizePlayerId(selectedPlayer);
    const hasPlayerConflict =
        Boolean(trimmedLocal) &&
        Boolean(normalizedSelected) &&
        detectedPlayer !== null &&
        detectedPlayer !== normalizedSelected;
    const isUnrecognizedPlayer =
        Boolean(trimmedLocal) && Boolean(normalizedSelected) && detectedPlayer === null;
    const labelFor = (id: string) => playerLabels?.[id] ?? id;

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

    const handlePick = async () => {
        const picked = await invoke<string | null>("pick_player_path");
        if (picked) {
            setLocal(picked);
            setPathValid(true);
            onCommit(picked);
        }
    };

    return (
        <div
            className="row"
            style={{ flexDirection: "column", alignItems: "stretch", gap: 0 }}
        >
            <div
                style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 54 }}
            >
                <div className="row-label">
                    <div>{t("pl_path")}</div>
                    <div className="row-desc">{t("pl_path_desc")}</div>
                </div>
                <div
                    className="row-control"
                    style={{ flexShrink: 1, minWidth: 0, gap: 6 }}
                >
                    <input
                        className={`input code${pathValid === false ? " error" : ""}`}
                        style={{ flex: 1, minWidth: 140 }}
                        value={local}
                        placeholder="/opt/homebrew/bin/mpv"
                        onChange={(e) => handleChange(e.target.value)}
                        onBlur={() => {
                            if (local !== value) onCommit(local);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                    />
                    <button
                        className="btn"
                        style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                        onClick={() => void handlePick()}
                    >
                        {t("pl_browse")}
                    </button>
                </div>
            </div>
            {pathValid === false && (
                <div
                    className="path-error-hint"
                    style={{ paddingLeft: 16, paddingBottom: 8 }}
                >
                    {t("pl_path_error")}
                </div>
            )}
            {hasPlayerConflict && detectedPlayer && (
                <div
                    className="path-warn-hint"
                    role="status"
                    style={{ paddingLeft: 16, paddingBottom: 8 }}
                >
                    {t("pl_path_conflict", {
                        detected: labelFor(detectedPlayer),
                        selected: labelFor(normalizedSelected),
                    })}
                </div>
            )}
            {isUnrecognizedPlayer && (
                <div
                    className="path-info-hint"
                    role="status"
                    style={{ paddingLeft: 16, paddingBottom: 8 }}
                >
                    {t("pl_path_unrecognized", {
                        selected: labelFor(normalizedSelected),
                    })}
                </div>
            )}
        </div>
    );
}

// ── Font picker row (custom popover dropdown) ──────────────────────────────────

// Module-level cache: the backend already memoizes the scan, but caching the
// resolved list here also skips the IPC round-trip and the empty-list flash when
// the System tab is reopened (the row remounts on every visit).
let cachedFonts: string[] | null = null;

export function FontPickerRow({
    value,
    onChange,
}: {
    value: string;
    onChange: (v: string) => void;
}) {
    const t = useI18n();
    const [fonts, setFonts] = useState<string[]>(cachedFonts ?? []);

    useEffect(() => {
        if (cachedFonts) return;
        invoke<string[]>("list_system_fonts")
            .then((list) => {
                cachedFonts = list;
                setFonts(list);
            })
            .catch(() => setFonts(["SF Pro Text", "Helvetica Neue", "Arial", "Roboto"]));
    }, []);

    // Build deduplicated option list: default sentinel + system fonts. Keep
    // the saved value selectable before the font list loads so the trigger
    // never misreports a saved custom font as "Default".
    const fontOptions = fonts
        .filter((f) => f.trim())
        .map((f) => ({ value: f, label: f }));
    const options = [{ value: "", label: t("sys_font_default") }, ...fontOptions];
    if (value.trim() && !fontOptions.some((o) => o.value === value)) {
        options.splice(1, 0, { value, label: value });
    }

    return (
        <div className="row">
            <div className="row-label">
                <div>{t("sys_font")}</div>
                <div className="row-desc">{t("sys_font_desc")}</div>
            </div>
            <div className="row-control">
                <SelectMenu
                    value={value}
                    options={options}
                    ariaLabel={t("sys_font")}
                    minWidth={190}
                    onChange={onChange}
                />
            </div>
        </div>
    );
}

/** Curated accent swatch dots + custom color-wheel picker (default = mono). */
export function AccentColorRow({
    value,
    onChange,
}: {
    value: string;
    onChange: (hex: string) => void;
}) {
    const t = useI18n();
    const normalized = value.trim().toLowerCase();
    const isCustom =
        normalized !== "" && !ACCENT_PRESETS.some((p) => p.hex === normalized);

    return (
        <div className="row">
            <div className="row-label">
                <div>{t("sys_accent_color")}</div>
                <div className="row-desc">{t("sys_accent_color_desc")}</div>
            </div>
            <div className="row-control accent-picker-row">
                {ACCENT_PRESETS.map((preset) => {
                    const active = normalized === preset.hex;
                    const label = t(preset.labelKey as I18nKey);
                    return (
                        <button
                            key={preset.id}
                            type="button"
                            className={`accent-dot${preset.hex === "" ? " is-mono" : ""}${active ? " active" : ""}`}
                            data-tip={label}
                            aria-label={label}
                            aria-pressed={active}
                            style={
                                preset.hex ? { backgroundColor: preset.hex } : undefined
                            }
                            onClick={() => onChange(preset.hex)}
                        />
                    );
                })}
                <label
                    className={`accent-dot accent-wheel${isCustom ? " active" : ""}`}
                    data-tip={t("accent_custom")}
                    style={isCustom ? { background: normalized } : undefined}
                >
                    <input
                        type="color"
                        value={normalized || "#9880d6"}
                        aria-label={t("accent_custom")}
                        onChange={(e) => onChange(e.target.value.toLowerCase())}
                    />
                </label>
            </div>
        </div>
    );
}

// ── Main component ─────────────────────────────────────────────────────────────

export function ChevronIcon({ open }: { open: boolean }) {
    return (
        <svg
            viewBox="0 0 16 16"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{
                transform: open ? "rotate(180deg)" : "none",
                transition: "transform 0.18s ease",
            }}
            aria-hidden="true"
            focusable="false"
        >
            <path d="M4 6l4 4 4-4" />
        </svg>
    );
}
