import {
    memo,
    useState,
    useEffect,
    useRef,
    useCallback,
    useDeferredValue,
    useMemo,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useI18n } from "../i18n";
import { useDocumentVisible } from "../hooks/useDocumentVisible";
import { useWindowActivity } from "../hooks/useWindowActivity";
import { maskSensitive } from "../logMask";

interface LogResponse {
    lines: string[];
    /** Absolute byte offsets where each line starts (optional on older backend). */
    offsets?: number[];
    next_bytes: number;
}
interface TailResponse {
    lines: string[];
    offsets?: number[];
    start_bytes: number;
    next_bytes: number;
}
interface BeforeResponse {
    lines: string[];
    offsets?: number[];
    start_bytes: number;
}

// One resident log line with a stable identity for React reconciliation.
interface LogLine {
    text: string;
    key: string;
}

// Per-line cache for display-only masking and filtering so live appends do not
// recompute unchanged resident lines.
interface LineDisplayCache {
    masked?: string;
    filterNeedle?: string;
    filterAnon?: boolean;
    filterMatch?: boolean;
}

// Module-level WeakMap keyed by resident line objects; entries are collected
// when lines are evicted or the view unmounts.
const lineDisplayCache = new WeakMap<LogLine, LineDisplayCache>();
interface LogPaths {
    app_log: string;
    mpv_log: string | null;
}
interface LogClearFailure {
    code?: string;
    stage?: string;
    kind?: string;
    message?: string;
    elevated_error?: string;
    diagnostic?: {
        path?: string;
    };
}
export type LogSource = "app" | "mpv";

// localStorage key holding the last user-picked mpv log path, so a manual
// choice is remembered and preferred over the config default on next launch.
const MPV_CUSTOM_KEY = "logs_mpv_custom_path";

// Adaptive live-tail backoff: stays responsive while logs arrive and relaxes
// during idle periods to avoid unnecessary metadata IPC.
const LOG_POLL_BACKOFF_STEPS_MS = [800, 1500, 3000, 5000] as const;

function nextLogPollDelayMs(idleStreak: number): number {
    const idx = Math.min(Math.max(0, idleStreak), LOG_POLL_BACKOFF_STEPS_MS.length - 1);
    return LOG_POLL_BACKOFF_STEPS_MS[idx];
}
// One page = newest 200 lines; older pages are fetched on scroll-up.
const PAGE_SIZE = 200;
// Hard cap on rendered lines so the DOM stays bounded even after live tailing
// and several older pages; trimming only happens at the bottom (live append).
const MAX_LINES = 3000;

// Parse a tracing/log4rs formatted line.
// Expected formats:
//   2026-06-19T12:34:56.789Z  INFO etlp: message
//   2026-06-19T12:34:56  INFO message
//   [INFO]  message
//   plain raw text
interface ParsedLine {
    time: string;
    level: "info" | "warn" | "error" | "debug" | "trace" | "raw";
    content: string;
}

function parseLogClearFailure(error: unknown): LogClearFailure | null {
    if (typeof error !== "string") return null;
    try {
        const parsed = JSON.parse(error) as LogClearFailure;
        return parsed.code === "LOG_CLEAR_FAILED" ? parsed : null;
    } catch {
        return null;
    }
}

function parseLine(raw: string): ParsedLine {
    // ISO timestamp + level
    const m1 = raw.match(
        /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?\s+(INFO|WARN|ERROR|DEBUG|TRACE)\s+(.*)$/i,
    );
    if (m1) {
        return {
            time: m1[1].replace("T", " "),
            level: m1[2].toLowerCase() as ParsedLine["level"],
            content: m1[3],
        };
    }

    // [LEVEL] format
    const m2 = raw.match(/^\s*\[(INFO|WARN|ERROR|DEBUG|TRACE)\]\s*(.*)$/i);
    if (m2) {
        return {
            time: "",
            level: m2[1].toLowerCase() as ParsedLine["level"],
            content: m2[2],
        };
    }

    // Level keyword anywhere near the start
    const m3 = raw.match(/\b(INFO|WARN|ERROR|DEBUG|TRACE)\b(.*)$/i);
    if (m3) {
        return {
            time: "",
            level: m3[1].toLowerCase() as ParsedLine["level"],
            content: m3[2].trim() || raw,
        };
    }

    return { time: "", level: "raw", content: raw };
}

const LogLineView = memo(function LogLineView({ raw }: { raw: string }) {
    const p = parseLine(raw);
    if (p.level === "raw") {
        return (
            <div className="log-line">
                <span className="log-content">{raw}</span>
            </div>
        );
    }
    return (
        <div className="log-line">
            {p.time && <span className="log-time">{p.time.slice(11)}</span>}
            <span className={`log-badge log-badge-${p.level}`}>
                {p.level.toUpperCase()}
            </span>
            <span className={`log-content ${p.level}`}>{p.content}</span>
        </div>
    );
});

function CopyGlyph() {
    return (
        <svg
            className="ico"
            viewBox="0 0 16 16"
            width="12"
            height="12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
        >
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.4" />
            <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
        </svg>
    );
}

export default function Logs({
    active,
    source = "app",
    onSourceChange,
    addToast,
    onLogActivity,
}: {
    active: boolean;
    /** Active log source, driven by the persistent page sub-nav. */
    source?: LogSource;
    onSourceChange?: (source: LogSource) => void;
    addToast: (message: string, error?: boolean) => void;
    /** Reports that the viewer just received appended lines (activity signal). */
    onLogActivity?: () => void;
}) {
    const t = useI18n();
    const [lines, setLines] = useState<LogLine[]>([]);
    const [autoScroll, setAutoScroll] = useState(true);
    const [filter, setFilter] = useState("");
    // Display-only anonymous mode; persisted so it survives a tab switch.
    const [anon, setAnon] = useState(() => localStorage.getItem("logs_anon") === "1");
    const [paths, setPaths] = useState<LogPaths | null>(null);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [hasOlder, setHasOlder] = useState(false);
    const [clearing, setClearing] = useState(false);
    const [confirmClear, setConfirmClear] = useState(false);
    const [copyingDiag, setCopyingDiag] = useState(false);
    // A user-picked mpv log file; falls back to the config-derived default.
    // Restored from localStorage so a manual pick survives a restart and keeps
    // priority over the default until the user resets it.
    const [mpvCustomPath, setMpvCustomPath] = useState<string | null>(
        () => localStorage.getItem(MPV_CUSTOM_KEY) || null,
    );

    const bodyRef = useRef<HTMLDivElement>(null);
    // Live-tail cursor: byte offset up to which we have appended new lines.
    const posRef = useRef(0);
    // Oldest loaded byte offset (where the next older page ends); 0 = at head.
    const oldestRef = useRef(0);
    // True until the very first tail page has been loaded for this source.
    const initializedRef = useRef(false);
    // React state is too slow as a re-entry guard for scroll storms. Keep a
    // synchronous gate so high-frequency wheel events cannot queue many
    // read_log_before IPC calls before `loadingOlder` renders.
    const loadingOlderRef = useRef(false);
    const loadEpochRef = useRef(0);
    const scrollRafRef = useRef<number | null>(null);
    const prependScrollRafRef = useRef<number | null>(null);
    const confirmClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const wakePollRef = useRef<(() => void) | null>(null);
    // Bumped on source switch, clear, or file rotation/truncation so line keys
    // from a previous file generation can never collide with the new file.
    const genRef = useRef(0);
    // Monotonic suffix used only when the backend does not return offsets.
    const fallbackSeqRef = useRef(0);
    // Mirror of the resident lines for synchronous capacity checks in loadOlder.
    const linesRef = useRef<LogLine[]>([]);

    const buildLogLines = useCallback(
        (texts: string[], offsets: number[] | undefined, gen: number): LogLine[] => {
            const out: LogLine[] = new Array(texts.length);
            for (let i = 0; i < texts.length; i++) {
                const off = offsets?.[i];
                const key =
                    typeof off === "number" && Number.isFinite(off)
                        ? `${gen}:${off}`
                        : `${gen}:i${fallbackSeqRef.current++}`;
                out[i] = { text: texts[i], key };
            }
            return out;
        },
        [],
    );

    useEffect(() => {
        linesRef.current = lines;
    }, [lines]);

    const resetConfirmClear = useCallback(() => {
        if (confirmClearTimerRef.current !== null) {
            clearTimeout(confirmClearTimerRef.current);
            confirmClearTimerRef.current = null;
        }
        setConfirmClear(false);
    }, []);

    useEffect(() => {
        invoke<LogPaths>("get_log_paths")
            .then(setPaths)
            .catch(() => {});
    }, []);

    // Drop a remembered pick whose file has since been deleted or rotated away,
    // so the view falls back to the default mpv log instead of a dead path.
    useEffect(() => {
        const saved = localStorage.getItem(MPV_CUSTOM_KEY);
        if (!saved) return;
        invoke<boolean>("path_exists", { path: saved })
            .then((exists) => {
                if (!exists) {
                    localStorage.removeItem(MPV_CUSTOM_KEY);
                    setMpvCustomPath(null);
                }
            })
            .catch(() => {});
    }, []);

    // The mpv log to read: a user-picked file wins over the config default.
    const effectiveMpvPath = mpvCustomPath ?? paths?.mpv_log ?? null;

    // Append newly-written lines (live tail). Returns byte offset plus whether
    // anything changed so the caller can reset or relax its polling backoff.
    const fetchTail = useCallback(
        async (
            since: number,
            path: string | null,
        ): Promise<{ nextBytes: number; changed: boolean }> => {
            try {
                const resp = await invoke<LogResponse>("get_log_lines", {
                    sinceBytes: since,
                    path,
                });
                const changed = resp.lines.length > 0 || resp.next_bytes !== since;
                // Cursor moved backwards: the file was rotated or truncated, so
                // start a new key generation and drop paging state from the old
                // file (its older bytes are unreachable and would collide).
                if (resp.next_bytes < since) {
                    genRef.current += 1;
                    oldestRef.current = 0;
                    setHasOlder(false);
                }
                if (resp.lines.length > 0) {
                    onLogActivity?.();
                    const incoming = buildLogLines(
                        resp.lines,
                        resp.offsets,
                        genRef.current,
                    );
                    setLines((prev) => {
                        const merged = [...prev, ...incoming];
                        const next =
                            merged.length > MAX_LINES ? merged.slice(-MAX_LINES) : merged;
                        linesRef.current = next;
                        return next;
                    });
                }
                return { nextBytes: resp.next_bytes, changed };
            } catch {
                return { nextBytes: since, changed: false };
            }
        },
        [buildLogLines, onLogActivity],
    );

    // Load an older page (scroll-up), preserving the visual scroll position by
    // restoring the distance from the bottom after the prepend.
    const loadOlder = useCallback(
        async (path: string | null) => {
            if (loadingOlderRef.current) return;
            if (oldestRef.current <= 0) {
                setHasOlder(false);
                return;
            }
            // Resident line cap reached: stop paging further back.
            if (linesRef.current.length >= MAX_LINES) {
                setHasOlder(false);
                return;
            }
            loadingOlderRef.current = true;
            setLoadingOlder(true);
            const epoch = loadEpochRef.current;
            const el = bodyRef.current;
            const prevHeight = el?.scrollHeight ?? 0;
            const prevTop = el?.scrollTop ?? 0;
            try {
                const resp = await invoke<BeforeResponse>("read_log_before", {
                    beforeBytes: oldestRef.current,
                    maxLines: PAGE_SIZE,
                    path,
                });
                if (epoch !== loadEpochRef.current) return;
                if (resp.lines.length > 0) {
                    const room = Math.max(0, MAX_LINES - linesRef.current.length);
                    if (room <= 0) {
                        setHasOlder(false);
                        return;
                    }
                    const capped = resp.lines.length > room;
                    // Keep the newest slice of the older page so it stays
                    // contiguous with the current top line; older lines beyond
                    // the cap are dropped and further paging stops.
                    const texts = capped ? resp.lines.slice(-room) : resp.lines;
                    const offsets = resp.offsets
                        ? capped
                            ? resp.offsets.slice(-room)
                            : resp.offsets
                        : undefined;
                    const older = buildLogLines(texts, offsets, genRef.current);
                    oldestRef.current = resp.start_bytes;
                    setHasOlder(!capped && resp.start_bytes > 0);
                    setLines((prev) => {
                        const merged = [...older, ...prev];
                        const next =
                            merged.length > MAX_LINES ? merged.slice(-MAX_LINES) : merged;
                        linesRef.current = next;
                        return next;
                    });
                    // Restore scroll so the viewport stays on the same lines.
                    if (prependScrollRafRef.current !== null) {
                        cancelAnimationFrame(prependScrollRafRef.current);
                    }
                    prependScrollRafRef.current = requestAnimationFrame(() => {
                        prependScrollRafRef.current = null;
                        const node = bodyRef.current;
                        if (node) {
                            node.scrollTop = node.scrollHeight - prevHeight + prevTop;
                        }
                    });
                } else {
                    setHasOlder(false);
                }
            } catch {
                /* ignore: paging is best-effort */
            } finally {
                if (epoch === loadEpochRef.current) {
                    loadingOlderRef.current = false;
                    setLoadingOlder(false);
                }
            }
        },
        [buildLogLines],
    );

    // Empty the active log file on disk, then reset the view to match. The live
    // poll keeps running and will pick up anything written afterwards.
    const clearLog = useCallback(async () => {
        if (clearing) return;
        const logPath = source === "mpv" ? effectiveMpvPath : null;
        if (source === "mpv" && !logPath) {
            setLines([]);
            return;
        }
        setClearing(true);
        try {
            await invoke("clear_log_file", { path: logPath });
        } catch (error) {
            const failure = parseLogClearFailure(error);
            const path = failure?.diagnostic?.path ?? logPath ?? paths?.app_log ?? "";
            const detail = failure
                ? t("logs_clear_failed_detail", {
                      kind: failure.kind ?? "unknown",
                      stage: failure.stage ?? "unknown",
                      path,
                  })
                : typeof error === "string"
                  ? error
                  : t("logs_clear_failed");
            addToast(detail, true);
            return;
        } finally {
            setClearing(false);
        }
        genRef.current += 1;
        linesRef.current = [];
        setLines([]);
        posRef.current = 0;
        oldestRef.current = 0;
        setHasOlder(false);
        setAutoScroll(true);
        // Explicitly cancel any long idle backoff timer so fresh lines written
        // right after clearing show up promptly.
        wakePollRef.current?.();
    }, [clearing, source, effectiveMpvPath, paths?.app_log, addToast, t]);

    const handleClearClick = useCallback(() => {
        if (clearing) return;
        if (!confirmClear) {
            setConfirmClear(true);
            if (confirmClearTimerRef.current !== null) {
                clearTimeout(confirmClearTimerRef.current);
            }
            confirmClearTimerRef.current = setTimeout(() => {
                confirmClearTimerRef.current = null;
                setConfirmClear(false);
            }, 3000);
            return;
        }
        resetConfirmClear();
        void clearLog();
    }, [clearing, confirmClear, resetConfirmClear, clearLog]);

    useEffect(() => {
        return () => {
            resetConfirmClear();
        };
    }, [source, effectiveMpvPath, active, resetConfirmClear]);

    // Reset the buffer when the log source changes (cleanup runs before the
    // polling effect restarts), so a source swap drops the old file's lines.
    useEffect(() => {
        return () => {
            loadEpochRef.current += 1;
            loadingOlderRef.current = false;
            posRef.current = 0;
            oldestRef.current = 0;
            initializedRef.current = false;
            genRef.current += 1;
            linesRef.current = [];
            if (prependScrollRafRef.current !== null) {
                cancelAnimationFrame(prependScrollRafRef.current);
                prependScrollRafRef.current = null;
            }
            setLines([]);
            setHasOlder(false);
            setLoadingOlder(false);
        };
    }, [source, effectiveMpvPath]);

    // Initialize with the newest page, then live-poll with adaptive backoff.
    // Gated on `active`, document visibility and the native minimized state so
    // the loop pauses while the tab or window is hidden/minimized (Windows
    // WebView2 can keep `document.hidden` false when minimized), and resets
    // immediately on source switch, wake, or manual clear.
    const documentVisible = useDocumentVisible();
    const { minimized } = useWindowActivity();
    useEffect(() => {
        const logPath = source === "mpv" ? effectiveMpvPath : null;
        if (!active || !documentVisible || minimized || (source === "mpv" && !logPath)) {
            wakePollRef.current = null;
            return;
        }

        let live = true;
        let idleStreak = 0;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let inFlight = false;
        let queuedWake = false;

        const schedule = (delayMs: number) => {
            if (!live) return;
            if (timer !== null) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                void runTick();
            }, delayMs);
        };

        const runTick = async () => {
            if (!live) return;
            if (inFlight) {
                queuedWake = true;
                return;
            }
            inFlight = true;
            try {
                // First activation for this source: load the tail page.
                if (!initializedRef.current) {
                    const resp = await invoke<TailResponse>("tail_log", {
                        maxLines: PAGE_SIZE,
                        path: logPath,
                    });
                    if (!live) return;
                    if (resp.lines.length > 0) onLogActivity?.();
                    const initial = buildLogLines(
                        resp.lines,
                        resp.offsets,
                        genRef.current,
                    );
                    linesRef.current = initial;
                    setLines(initial);
                    posRef.current = resp.next_bytes;
                    oldestRef.current = resp.start_bytes;
                    setHasOlder(resp.start_bytes > 0);
                    initializedRef.current = true;
                }
                const { nextBytes, changed } = await fetchTail(posRef.current, logPath);
                if (!live) return;
                posRef.current = nextBytes;
                idleStreak = changed ? 0 : idleStreak + 1;
            } catch {
                idleStreak += 1;
            } finally {
                inFlight = false;
                if (live) {
                    if (queuedWake) {
                        queuedWake = false;
                        idleStreak = 0;
                        schedule(0);
                    } else {
                        schedule(nextLogPollDelayMs(idleStreak));
                    }
                }
            }
        };

        wakePollRef.current = () => {
            if (!live) return;
            idleStreak = 0;
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            if (inFlight) {
                queuedWake = true;
            } else {
                schedule(0);
            }
        };

        schedule(0);

        return () => {
            live = false;
            wakePollRef.current = null;
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
        };
    }, [
        active,
        documentVisible,
        minimized,
        source,
        effectiveMpvPath,
        fetchTail,
        buildLogLines,
        onLogActivity,
    ]);

    useEffect(() => {
        if (autoScroll && bodyRef.current) {
            bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
        }
    }, [lines, autoScroll]);

    // Defer the filter so typing stays responsive on large buffers; the
    // expensive filtering runs at lower priority and is memoized.
    const deferredFilter = useDeferredValue(filter);
    const displayed = useMemo(() => {
        const cache = lineDisplayCache;
        const needle = deferredFilter ? deferredFilter.toLowerCase() : "";
        const out: { key: string; text: string }[] = [];
        for (const line of lines) {
            let entry = cache.get(line);
            if (!entry) {
                entry = {};
                cache.set(line, entry);
            }
            let text = line.text;
            if (anon) {
                if (entry.masked === undefined) {
                    entry.masked = maskSensitive(line.text);
                }
                text = entry.masked;
            }
            if (needle) {
                if (
                    entry.filterNeedle !== needle ||
                    entry.filterAnon !== anon ||
                    entry.filterMatch === undefined
                ) {
                    entry.filterNeedle = needle;
                    entry.filterAnon = anon;
                    entry.filterMatch = text.toLowerCase().includes(needle);
                }
                if (!entry.filterMatch) continue;
            }
            out.push({ key: line.key, text });
        }
        return out;
    }, [lines, deferredFilter, anon]);
    const handleScrollFrame = useCallback(() => {
        scrollRafRef.current = null;
        const el = bodyRef.current;
        if (!el) return;
        setAutoScroll(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
        // Near the top → page in older lines.
        if (el.scrollTop < 60 && hasOlder && !loadingOlderRef.current) {
            const logPath = source === "mpv" ? effectiveMpvPath : null;
            void loadOlder(logPath);
        }
    }, [effectiveMpvPath, hasOlder, loadOlder, source]);

    const handleScroll = useCallback(() => {
        if (scrollRafRef.current !== null) return;
        scrollRafRef.current = requestAnimationFrame(handleScrollFrame);
    }, [handleScrollFrame]);

    useEffect(() => {
        return () => {
            if (scrollRafRef.current !== null) {
                cancelAnimationFrame(scrollRafRef.current);
                scrollRafRef.current = null;
            }
            if (prependScrollRafRef.current !== null) {
                cancelAnimationFrame(prependScrollRafRef.current);
                prependScrollRafRef.current = null;
            }
        };
    }, []);

    const handleOpenLogFolder = async () => {
        try {
            await invoke("open_log_folder");
        } catch {
            /* ignore: opening the folder is best-effort */
        }
    };

    const handlePickMpvLog = async () => {
        const selected = await open({
            multiple: false,
            directory: false,
            filters: [{ name: "Log", extensions: ["log", "txt"] }],
        });
        if (typeof selected === "string") {
            // Remember the pick so it is preferred over the default next launch.
            localStorage.setItem(MPV_CUSTOM_KEY, selected);
            setMpvCustomPath(selected);
            onSourceChange?.("mpv");
            genRef.current += 1;
            linesRef.current = [];
            setLines([]);
            posRef.current = 0;
            oldestRef.current = 0;
            initializedRef.current = false;
            setHasOlder(false);
        }
    };

    // Forget the remembered pick and fall back to the config-derived default
    // mpv log under the log folder. The source-reset is handled by the effect
    // keyed on `effectiveMpvPath`, so we only clear the buffer cursors here.
    const handleResetMpvLog = () => {
        localStorage.removeItem(MPV_CUSTOM_KEY);
        setMpvCustomPath(null);
        onSourceChange?.("mpv");
        genRef.current += 1;
        linesRef.current = [];
        setLines([]);
        posRef.current = 0;
        oldestRef.current = 0;
        initializedRef.current = false;
        setHasOlder(false);
    };

    // Fallback diagnostic entry: copies the most recent Bangumi failure
    // diagnostic as sanitized Markdown.
    const handleCopyRecentDiagnostic = useCallback(async () => {
        if (copyingDiag) return;
        setCopyingDiag(true);
        try {
            const md = await invoke<string>("build_sync_diagnostic_markdown", {
                recordId: null,
            });
            if (!md || !md.trim()) {
                addToast(t("logs_diag_none"), true);
                return;
            }
            await navigator.clipboard.writeText(md);
            addToast(t("logs_diag_copied"));
        } catch (e) {
            // Distinguish "backend has no diagnostic record" from a clipboard
            // (or IPC) failure so a denied clipboard is never misreported as
            // "nothing to copy".
            const msg = String(e);
            addToast(
                msg.includes("no_diagnostic_record")
                    ? t("logs_diag_none")
                    : t("ov_diag_copy_failed"),
                true,
            );
        } finally {
            setCopyingDiag(false);
        }
    }, [addToast, copyingDiag, t]);

    // mpv view is usable when a default log exists or the user picked a file.
    const hasMpv = Boolean(effectiveMpvPath);

    return (
        <div className="log-container view-enter">
            <div className="log-toolbar">
                <div className="log-toolbar-leading">
                    {lines.length > 0 && (
                        <span className="log-line-count">
                            {lines.length} {t("logs_lines", { count: lines.length })}
                        </span>
                    )}
                    {!autoScroll && lines.length > 0 && (
                        <button
                            type="button"
                            className="btn-text log-jump-latest"
                            onClick={() => {
                                if (bodyRef.current)
                                    bodyRef.current.scrollTop =
                                        bodyRef.current.scrollHeight;
                                setAutoScroll(true);
                            }}
                        >
                            {t("logs_latest")}
                        </button>
                    )}
                </div>

                <div className="log-toolbar-actions">
                    {source === "mpv" && mpvCustomPath && (
                        <button
                            className="btn log-toolbar-btn"
                            onClick={handleResetMpvLog}
                            data-tip={t("logs_reset_mpv_title")}
                        >
                            {t("logs_reset_mpv")}
                        </button>
                    )}
                    {source === "mpv" && (
                        <button
                            className="btn log-toolbar-btn"
                            onClick={() => void handlePickMpvLog()}
                            data-tip={effectiveMpvPath ?? undefined}
                        >
                            {t("logs_pick_mpv")}
                        </button>
                    )}
                    <button
                        className="btn log-toolbar-btn"
                        onClick={() => void handleOpenLogFolder()}
                    >
                        {t("logs_open_folder")}
                    </button>
                    <span className="tip-wrap" data-tip={t("logs_diag_copy_tip")}>
                        <button
                            className="btn log-toolbar-btn btn-with-icon"
                            disabled={copyingDiag}
                            onClick={() => void handleCopyRecentDiagnostic()}
                        >
                            <CopyGlyph />
                            <span>{t("logs_diag_copy")}</span>
                        </button>
                    </span>
                    <input
                        className="input log-filter-input"
                        placeholder={t("logs_filter")}
                        value={filter}
                        onChange={(e) => setFilter(e.target.value)}
                    />
                    <button
                        className={`btn log-toolbar-btn${anon ? " btn-ink" : ""}`}
                        data-tip={t("logs_anon_title")}
                        onClick={() => {
                            const next = !anon;
                            setAnon(next);
                            localStorage.setItem("logs_anon", next ? "1" : "0");
                        }}
                    >
                        {t("logs_anon")}
                    </button>
                    <button
                        className={`btn log-toolbar-btn log-clear-btn${
                            confirmClear ? " btn-danger" : ""
                        }`}
                        onClick={handleClearClick}
                        onBlur={() => {
                            if (confirmClear) resetConfirmClear();
                        }}
                        disabled={clearing}
                    >
                        {clearing
                            ? t("logs_clearing")
                            : confirmClear
                              ? t("logs_clear_confirm")
                              : t("logs_clear")}
                    </button>
                </div>
            </div>

            <div className="log-body-wrap">
                <div className="log-body" ref={bodyRef} onScroll={handleScroll}>
                    {displayed.length === 0 ? (
                        <span className="log-empty">
                            {source === "mpv" && !hasMpv
                                ? t("logs_no_mpv")
                                : t("logs_empty")}
                        </span>
                    ) : (
                        <>
                            {(loadingOlder || hasOlder) && (
                                <div className="log-older-hint">
                                    {loadingOlder
                                        ? t("logs_loading_older")
                                        : t("logs_scroll_older")}
                                </div>
                            )}
                            {displayed.map((line) => (
                                <LogLineView key={line.key} raw={line.text} />
                            ))}
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
