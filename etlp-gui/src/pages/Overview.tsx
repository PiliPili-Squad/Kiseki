import {
    useState,
    useEffect,
    useCallback,
    useRef,
    useMemo,
    useLayoutEffect,
    type FocusEvent as ReactFocusEvent,
    type MouseEvent as ReactMouseEvent,
    type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n, useLocale } from "../i18n";
import { localizeSyncReason } from "../syncReason";
import { useDocumentVisible } from "../hooks/useDocumentVisible";
import { prefersReducedMotion } from "../display";
import { BangumiIcon, TraktIcon } from "../components/PlatformIcons";
import { formatUptimeWithSeconds } from "../uptime";
import type { ServerStatus } from "../App";

type SyncPlatform = "bangumi" | "trakt";

type SyncOutcome =
    | {
          kind: "succeeded";
          target_title: string;
          current_summary: string;
          backfill_summary: string;
          backfill_count: number;
          backfill_single_segment: boolean;
          episodes_summary: string;
          url: string | null;
      }
    | {
          kind: "already_watched";
          target_title: string;
          current_summary: string;
          episodes_summary: string;
          url: string | null;
      }
    | {
          kind: "partial";
          target_title: string;
          current_summary: string;
          backfill_summary: string;
          backfill_count: number;
          backfill_single_segment: boolean;
          episodes_summary: string;
          url: string | null;
          reason: string;
      }
    | {
          kind: "failed";
          target_title: string;
          reason: string;
          url: string | null;
          open_mapping?: boolean;
          mapping_hint?: string | null;
          search_url?: string | null;
      }
    | { kind: "no_op" };

interface SyncPlatformResult {
    platform: SyncPlatform;
    outcome: SyncOutcome;
}

interface RecentSyncsPage {
    total: number;
    records: SyncRecord[];
}

interface PlaybackMeta {
    server: string;
    item_id?: string | null;
    series_id?: string | null;
    season_number?: number | null;
    index?: number | null;
    item_type?: string | null;
    web_url?: string | null;
}

interface SyncRecord {
    id: number;
    timestamp_ms: number;
    title: string;
    series_title: string;
    season_label: string | null;
    watched_summary: string;
    backfill_count: number;
    is_movie: boolean;
    results: SyncPlatformResult[];
    /** Presence marks a Bangumi failure/partial/unmatched record. */
    bangumi_diagnostic?: unknown | null;
    /** Optional safe media-server metadata for jump-back & local timeline. */
    playback?: PlaybackMeta | null;
}

interface SyncConfigFlags {
    bangumi_enabled?: boolean;
    bangumi_access_token?: string;
    trakt_enabled?: boolean;
    trakt_enable_host?: string;
    trakt_token_present?: boolean;
}

const BGM_SEARCH_PREFIX = "https://bgm.tv/subject_search/";
const PAGE_STEP = 30;
export const HOME_CURTAIN_KEY = "kiseki-home-curtain";
const CURTAIN_PULL_TRIGGER_HEIGHT = 24;
const CURTAIN_PULL_TRIGGER_HALF_WIDTH = 36;

type CurtainPref = "open" | "closed" | null;

function readCurtainPref(): CurtainPref {
    try {
        const raw = localStorage.getItem(HOME_CURTAIN_KEY);
        return raw === "open" || raw === "closed" ? raw : null;
    } catch {
        return null;
    }
}

function clamp01(value: number): number {
    return Math.min(1, Math.max(0, value));
}

interface UpDragState {
    startX: number;
    startY: number;
    lastY: number;
    lastT: number;
    moved: boolean;
    fromLift: boolean;
    pid: number;
}

interface DownDragState {
    startX: number;
    startY: number;
    lastY: number;
    lastT: number;
    moved: boolean;
    pid: number;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function formatClock(ts: number): string {
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function dayKey(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function isSameDay(a: Date, b: Date): boolean {
    return (
        a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate()
    );
}

function platformLabel(p: SyncPlatform): string {
    return p === "bangumi" ? "Bangumi" : "Trakt";
}

function serverDisplayName(server: string): string {
    const s = server.trim().toLowerCase();
    if (s === "emby") return "Emby";
    if (s === "jellyfin") return "Jellyfin";
    if (s === "plex") return "Plex";
    return server.trim() || "Media Server";
}

function recordHasFailure(rec: SyncRecord): boolean {
    return rec.results.some(
        (r) => r.outcome.kind === "failed" || r.outcome.kind === "partial",
    );
}

function recordAllAlreadyWatched(rec: SyncRecord): boolean {
    const actionable = rec.results.filter((r) => r.outcome.kind !== "no_op");
    return (
        actionable.length > 0 &&
        actionable.every((r) => r.outcome.kind === "already_watched")
    );
}

function decodeSearchUrl(url: string): string {
    if (!url.startsWith(BGM_SEARCH_PREFIX)) return url;
    try {
        return (
            BGM_SEARCH_PREFIX + decodeURIComponent(url.slice(BGM_SEARCH_PREFIX.length))
        );
    } catch {
        return url;
    }
}

/** Pick the primary watched Bangumi item when multiple subjects exist. */
function pickPrimaryBangumiIndex(bgmItems: SyncPlatformResult[]): number {
    if (bgmItems.length <= 1) return 0;
    // Prefer the entry representing the episode(s) just watched (non-empty
    // `current_summary`); when multiple match, the last one is typically the
    // newest season in multi-season backfill order.
    let bestWithCurrent = -1;
    for (let i = 0; i < bgmItems.length; i += 1) {
        const o = bgmItems[i].outcome;
        if (
            (o.kind === "succeeded" ||
                o.kind === "partial" ||
                o.kind === "already_watched") &&
            o.current_summary?.trim()
        ) {
            bestWithCurrent = i;
        }
    }
    if (bestWithCurrent >= 0) return bestWithCurrent;
    return 0;
}

/** Format the concise episode token shown after a Trakt title. */
function formatTraktEpisode(rec: SyncRecord, currentSummary: string): string {
    if (rec.is_movie) return "";
    const cur = currentSummary.trim();
    const season = rec.season_label?.trim() || "";
    if (!cur) return season;
    if (!season) return cur;
    // Avoid duplicating season if `current_summary` already starts with `S`.
    if (/^S\d+/i.test(cur)) return cur;
    return `${season}${cur}`;
}

/** Strip a legacy trailing season suffix (`Show S1`) from Trakt titles. */
function cleanTraktTitle(title: string, seasonLabel: string | null | undefined): string {
    const trimmed = title.trim();
    const season = seasonLabel?.trim();
    if (!season) return trimmed;
    const suffix = ` ${season}`;
    return trimmed.endsWith(suffix) ? trimmed.slice(0, -suffix.length).trim() : trimmed;
}

/** Condense a failure reason to a short badge label; full reason stays in tooltip. */
function shortErrorBadge(reason: string): string {
    const clean = reason.trim();
    if (!clean) return "Error";
    return clean.length > 14 ? `${clean.slice(0, 13)}…` : clean;
}

function SearchGlyph() {
    return (
        <svg
            className="cap-search-ico"
            width="11"
            height="11"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
        >
            <circle cx="7" cy="7" r="4.6" stroke="currentColor" strokeWidth="1.5" />
            <path
                d="M10.6 10.6L13.8 13.8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
            />
        </svg>
    );
}

function CopyGlyph() {
    return (
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect
                x="5"
                y="5"
                width="8"
                height="9"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.4"
            />
            <path
                d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-5A1.5 1.5 0 0 0 3 3.5v7A1.5 1.5 0 0 0 4.5 12H5"
                stroke="currentColor"
                strokeWidth="1.4"
            />
        </svg>
    );
}

function ChevronGlyph() {
    return (
        <svg
            className="chev-mini"
            width="10"
            height="10"
            viewBox="0 0 12 12"
            fill="none"
            aria-hidden="true"
        >
            <path
                d="M3 4.5L6 7.5L9 4.5"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

interface Props {
    addToast: (msg: string, err?: boolean) => void;
    status: ServerStatus;
    staticMotion?: boolean;
    onOpenBangumiMapping: (prefill?: string) => void;
    onOpenSync: () => void;
    onToggleService?: () => void;
    serviceBusy?: boolean;
    /** Bumped when onboarding writes config behind the Overview's back. */
    configRev?: number;
}

/**
 * Isolated 1-second seconds-precision uptime strip (`UPTIME 14m 28s`) for the
 * running empty state so Overview itself never re-renders every second.
 */
function ServiceUptimeStrip({
    uptimeSecs,
    visible,
    stopped,
}: {
    uptimeSecs: number | null;
    visible: boolean;
    stopped: boolean;
}) {
    const [uptime, setUptime] = useState(uptimeSecs ?? 0);

    useEffect(() => {
        if (uptimeSecs == null) {
            const reset = setTimeout(() => setUptime(0), 0);
            return () => clearTimeout(reset);
        }
        const anchoredAt = Date.now();
        const sync = setTimeout(() => setUptime(uptimeSecs), 0);
        if (!visible) return () => clearTimeout(sync);
        const iv = setInterval(() => {
            setUptime(uptimeSecs + Math.floor((Date.now() - anchoredAt) / 1000));
        }, 1000);
        return () => {
            clearTimeout(sync);
            clearInterval(iv);
        };
    }, [uptimeSecs, visible]);

    if (!stopped && uptimeSecs == null) return null;
    return (
        <div className="empty-arch-strip">
            <div className="empty-arch-cell">
                {stopped ? (
                    <span className="empty-arch-v is-stopped">STOPPED</span>
                ) : (
                    <>
                        <span className="empty-arch-k">UPTIME</span>
                        <span className="empty-arch-v">
                            {formatUptimeWithSeconds(uptime)}
                        </span>
                    </>
                )}
            </div>
        </div>
    );
}

/** Cheap identity signature so unchanged poll results keep the same state. */
function syncsSignature(list: SyncRecord[]): string {
    return list
        .map(
            (rec) =>
                `${rec.id}:${rec.timestamp_ms}:${rec.results.length}:${
                    rec.bangumi_diagnostic != null ? 1 : 0
                }:${rec.playback?.web_url ?? ""}`,
        )
        .join("|");
}

interface DrawerEntry {
    key: string;
    platform: SyncPlatform;
    name: string;
    eps: string;
    kind: "ok" | "partial" | "failed";
    badge?: string;
    tip?: string;
    url: string | null;
    openMapping?: boolean;
    mappingHint?: string | null;
    searchUrl?: string | null;
}

interface TimelineTipAnchor {
    row: HTMLDivElement;
    primary: string;
}

/**
 * Fixed-position timeline tooltip rendered in a body portal. Measured against
 * the row and its scroll viewport so it stays above the row without being
 * clipped or entering the topbar; hidden when the row is out of view or has
 * insufficient space above it. Uses logical inline coordinates for RTL.
 */
function TimelineTooltip({
    anchor,
    primary,
}: {
    anchor: HTMLDivElement;
    primary: string;
}) {
    const tipRef = useRef<HTMLDivElement>(null);
    const [coords, setCoords] = useState<{
        anchor: HTMLDivElement;
        top: number;
        start: number;
        maxWidth: number;
    } | null>(null);

    useLayoutEffect(() => {
        const measure = () => {
            const tip = tipRef.current;
            if (!tip || !anchor.isConnected) {
                setCoords(null);
                return;
            }
            const rowRect = anchor.getBoundingClientRect();
            const viewport =
                anchor.closest<HTMLElement>(".ov-trail") ??
                anchor.closest<HTMLElement>(".viewport");
            const bounds = viewport
                ? viewport.getBoundingClientRect()
                : { top: 0, bottom: window.innerHeight };
            const tipHeight = tip.getBoundingClientRect().height;
            const top = rowRect.top - 2 - tipHeight;
            if (
                rowRect.bottom <= bounds.top ||
                rowRect.top >= bounds.bottom ||
                top < bounds.top
            ) {
                setCoords(null);
                return;
            }
            const rtl = window.getComputedStyle(anchor).direction === "rtl";
            const start = rtl
                ? window.innerWidth - rowRect.right + 78
                : rowRect.left + 78;
            const maxWidth = Math.min(
                Math.max(40, rowRect.width - 86),
                Math.max(40, window.innerWidth - 16),
            );
            setCoords((prev) =>
                prev &&
                prev.anchor === anchor &&
                prev.top === top &&
                prev.start === start &&
                prev.maxWidth === maxWidth
                    ? prev
                    : { anchor, top, start, maxWidth },
            );
        };
        const scroller = anchor.closest<HTMLElement>(".ov-trail");
        measure();
        window.addEventListener("resize", measure);
        window.addEventListener("scroll", measure, true);
        scroller?.addEventListener("scroll", measure, { passive: true });
        return () => {
            window.removeEventListener("resize", measure);
            window.removeEventListener("scroll", measure, true);
            scroller?.removeEventListener("scroll", measure);
        };
    }, [anchor]);

    const placed = coords && coords.anchor === anchor ? coords : null;

    return createPortal(
        <div
            ref={tipRef}
            className="tl-tip"
            aria-hidden="true"
            style={
                placed
                    ? {
                          top: placed.top,
                          insetInlineStart: placed.start,
                          maxWidth: placed.maxWidth,
                      }
                    : { top: 0, insetInlineStart: 0, visibility: "hidden" }
            }
        >
            <span>{primary}</span>
        </div>,
        document.body,
    );
}

export default function Overview({
    addToast,
    status,
    staticMotion = false,
    onOpenBangumiMapping,
    onOpenSync,
    onToggleService,
    serviceBusy = false,
    configRev = 0,
}: Props) {
    const t = useI18n();
    const locale = useLocale();
    const documentVisible = useDocumentVisible();
    const [recentSyncs, setRecentSyncs] = useState<SyncRecord[]>([]);
    const [totalSyncs, setTotalSyncs] = useState(0);
    const [syncConfigured, setSyncConfigured] = useState(false);
    const [initialLoaded, setInitialLoaded] = useState(false);
    const [expanded, setExpanded] = useState<Record<number, boolean>>({});
    const [copyingId, setCopyingId] = useState<number | null>(null);
    const [hoverTip, setHoverTip] = useState<TimelineTipAnchor | null>(null);
    const [focusTip, setFocusTip] = useState<TimelineTipAnchor | null>(null);
    const activeTip = hoverTip ?? focusTip;
    const syncsEpochRef = useRef(0);
    const syncsSigRef = useRef("");
    const visibleCountRef = useRef(PAGE_STEP);
    const lastConfigErrorRef = useRef<string | null>(null);
    const [curtainPref, setCurtainPref] = useState<CurtainPref>(() => readCurtainPref());
    const [curtainDragging, setCurtainDragging] = useState(false);
    const [curtainAnimating, setCurtainAnimating] = useState(false);
    const [showPull, setShowPull] = useState(false);
    const stageRef = useRef<HTMLDivElement>(null);
    const trailRef = useRef<HTMLElement>(null);
    const curtainRef = useRef<HTMLElement>(null);
    const liftRef = useRef<HTMLButtonElement>(null);
    const dialCoreRef = useRef<HTMLButtonElement>(null);
    const pullRef = useRef<HTMLButtonElement>(null);
    const animTimerRef = useRef<number | null>(null);
    const blockClickRef = useRef(false);
    const blockClickTimerRef = useRef<number | null>(null);
    const upDragRef = useRef<UpDragState | null>(null);
    const downDragRef = useRef<DownDragState | null>(null);
    const progressRef = useRef(0);
    const prevOpenRef = useRef<boolean | null>(null);
    const firstCurtainApplyRef = useRef(true);
    const pendingFocusRef = useRef<"trail" | "lift" | "core" | null>(null);

    const recordsExist = recentSyncs.length > 0;
    const isOpen = initialLoaded && recordsExist && curtainPref !== "closed";

    const clearAnimTimer = useCallback(() => {
        if (animTimerRef.current !== null) {
            window.clearTimeout(animTimerRef.current);
            animTimerRef.current = null;
        }
    }, []);

    const settleCurtain = useCallback(
        (p: number, animated: boolean) => {
            const el = curtainRef.current;
            if (!el) return;
            const target = clamp01(p);
            progressRef.current = target;
            const useAnim = animated && !staticMotion && !prefersReducedMotion();
            if (animTimerRef.current !== null) {
                window.clearTimeout(animTimerRef.current);
                animTimerRef.current = null;
            }
            el.style.transition = useAnim
                ? "transform 420ms cubic-bezier(0.22, 1, 0.36, 1)"
                : "none";
            el.style.transform = `translate3d(0, ${(-target * 100).toFixed(3)}%, 0)`;
            if (useAnim) {
                setCurtainAnimating(true);
                animTimerRef.current = window.setTimeout(() => {
                    animTimerRef.current = null;
                    setCurtainAnimating(false);
                }, 460);
            } else {
                setCurtainAnimating(false);
            }
        },
        [staticMotion],
    );

    const setCurtainProgress = useCallback((p: number) => {
        const el = curtainRef.current;
        if (!el) return;
        const target = clamp01(p);
        progressRef.current = target;
        el.style.transition = "none";
        el.style.transform = `translate3d(0, ${(-target * 100).toFixed(3)}%, 0)`;
    }, []);

    useLayoutEffect(() => {
        if (!initialLoaded) return;
        const first = firstCurtainApplyRef.current;
        const target = isOpen ? 1 : 0;
        if (first) {
            firstCurtainApplyRef.current = false;
            settleCurtain(target, false);
            return;
        }
        const shouldAnimate = Math.abs(progressRef.current - target) > 0.001;
        settleCurtain(target, shouldAnimate);
    }, [initialLoaded, isOpen, recordsExist, settleCurtain]);

    useEffect(() => {
        return () => {
            if (animTimerRef.current !== null) {
                window.clearTimeout(animTimerRef.current);
                animTimerRef.current = null;
            }
            if (blockClickTimerRef.current !== null) {
                window.clearTimeout(blockClickTimerRef.current);
                blockClickTimerRef.current = null;
            }
            document.body.style.userSelect = "";
        };
    }, []);

    const showHoverTip = useCallback((row: HTMLDivElement, primary: string) => {
        setHoverTip({ row, primary });
    }, []);

    const hideHoverTip = useCallback((row: HTMLDivElement) => {
        setHoverTip((prev) => (prev?.row === row ? null : prev));
    }, []);

    const showFocusTip = useCallback((row: HTMLDivElement, primary: string) => {
        setFocusTip({ row, primary });
    }, []);

    const hideFocusTip = useCallback((row: HTMLDivElement) => {
        setFocusTip((prev) => (prev?.row === row ? null : prev));
    }, []);

    const clearRowTips = useCallback(() => {
        setHoverTip(null);
        setFocusTip(null);
    }, []);

    const suppressNextClick = useCallback(() => {
        blockClickRef.current = true;
        if (blockClickTimerRef.current !== null) {
            window.clearTimeout(blockClickTimerRef.current);
        }
        blockClickTimerRef.current = window.setTimeout(() => {
            blockClickRef.current = false;
            blockClickTimerRef.current = null;
        }, 150);
    }, []);

    const handleStageClickCapture = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
        if (!blockClickRef.current) return;
        blockClickRef.current = false;
        if (blockClickTimerRef.current !== null) {
            window.clearTimeout(blockClickTimerRef.current);
            blockClickTimerRef.current = null;
        }
        e.preventDefault();
        e.stopPropagation();
    }, []);

    const handleStageFocusCapture = useCallback(
        (e: ReactFocusEvent<HTMLDivElement>) => {
            if (!initialLoaded) return;
            const target = e.target as HTMLElement;
            if (isOpen && curtainRef.current?.contains(target)) {
                e.stopPropagation();
                trailRef.current?.focus({ preventScroll: true });
            } else if (!isOpen && trailRef.current?.contains(target)) {
                e.stopPropagation();
                (liftRef.current ?? dialCoreRef.current)?.focus({
                    preventScroll: true,
                });
            } else if (!isOpen && pullRef.current === target) {
                e.stopPropagation();
                dialCoreRef.current?.focus({ preventScroll: true });
            }
        },
        [initialLoaded, isOpen],
    );

    const handleStagePointerMove = useCallback(
        (e: ReactPointerEvent<HTMLDivElement>) => {
            if (
                !isOpen ||
                !recordsExist ||
                curtainAnimating ||
                (upDragRef.current?.moved ?? false) ||
                (downDragRef.current?.moved ?? false)
            ) {
                setShowPull((prev) => (prev ? false : prev));
                return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const pullRect = pullRef.current?.getBoundingClientRect();
            const overPull =
                showPull &&
                pullRect !== undefined &&
                e.clientX >= pullRect.left &&
                e.clientX <= pullRect.right &&
                e.clientY >= pullRect.top &&
                e.clientY <= pullRect.bottom;
            const dx = e.clientX - (rect.left + rect.width / 2);
            const nearTop =
                overPull ||
                (e.clientY - rect.top <= CURTAIN_PULL_TRIGGER_HEIGHT &&
                    Math.abs(dx) <= CURTAIN_PULL_TRIGGER_HALF_WIDTH);
            setShowPull((prev) => (prev === nearTop ? prev : nearTop));
        },
        [isOpen, recordsExist, curtainAnimating, showPull],
    );

    const handleStagePointerLeave = useCallback(() => {
        setShowPull((prev) => (prev ? false : prev));
    }, []);

    const requestCurtain = useCallback(
        (nextOpen: boolean, focusTarget: "trail" | "lift" | "core" | null) => {
            if (nextOpen && !recordsExist) return;
            if (nextOpen === isOpen) return;
            try {
                localStorage.setItem(HOME_CURTAIN_KEY, nextOpen ? "open" : "closed");
            } catch {
                /* ignore */
            }
            if (focusTarget) pendingFocusRef.current = focusTarget;
            if (!nextOpen) clearRowTips();
            setShowPull(false);
            setCurtainPref(nextOpen ? "open" : "closed");
        },
        [recordsExist, isOpen, clearRowTips],
    );

    const handleLiftClick = useCallback(() => {
        requestCurtain(true, "trail");
    }, [requestCurtain]);

    const handlePullClick = useCallback(() => {
        if (!recordsExist || !isOpen) return;
        requestCurtain(false, "lift");
    }, [isOpen, recordsExist, requestCurtain]);

    const handlePullPointerDown = useCallback(
        (e: ReactPointerEvent<HTMLButtonElement>) => {
            if (e.button !== 0 || !isOpen || !recordsExist || curtainAnimating) {
                return;
            }
            downDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                lastY: e.clientY,
                lastT: performance.now(),
                moved: false,
                pid: e.pointerId,
            };
        },
        [isOpen, recordsExist, curtainAnimating],
    );

    const handleCurtainPointerDown = useCallback(
        (e: ReactPointerEvent<HTMLElement>) => {
            if (
                e.button !== 0 ||
                !e.isPrimary ||
                !recordsExist ||
                isOpen ||
                curtainAnimating
            ) {
                return;
            }
            upDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                lastY: e.clientY,
                lastT: performance.now(),
                moved: false,
                fromLift: liftRef.current?.contains(e.target as Node) ?? false,
                pid: e.pointerId,
            };
        },
        [isOpen, recordsExist, curtainAnimating],
    );

    useEffect(() => {
        if (!initialLoaded) return;

        const finishToggle = (
            nextOpen: boolean,
            focusTarget: "trail" | "lift" | "core",
            persist: boolean,
        ) => {
            if (nextOpen !== isOpen) {
                if (persist) {
                    try {
                        localStorage.setItem(
                            HOME_CURTAIN_KEY,
                            nextOpen ? "open" : "closed",
                        );
                    } catch {
                        /* ignore */
                    }
                }
                pendingFocusRef.current = focusTarget;
                if (!nextOpen) clearRowTips();
                setShowPull(false);
                setCurtainPref(nextOpen ? "open" : "closed");
                return;
            }
            settleCurtain(nextOpen ? 1 : 0, true);
        };

        const onMove = (e: globalThis.PointerEvent) => {
            const up = upDragRef.current;
            if (up) {
                const dx = e.clientX - up.startX;
                const dy = e.clientY - up.startY;
                if (!up.moved) {
                    if (Math.hypot(dx, dy) <= 24) return;
                    if (dy >= 0) {
                        upDragRef.current = null;
                        return;
                    }
                    up.moved = true;
                    clearAnimTimer();
                    setCurtainAnimating(false);
                    setCurtainDragging(true);
                    setShowPull(false);
                    document.body.style.userSelect = "none";
                    try {
                        curtainRef.current?.setPointerCapture(up.pid);
                    } catch {
                        /* ignore */
                    }
                }
                const height = stageRef.current?.clientHeight || 1;
                setCurtainProgress(-dy / height);
                up.lastY = e.clientY;
                up.lastT = performance.now();
                return;
            }

            const down = downDragRef.current;
            if (down) {
                const dyDown = e.clientY - down.startY;
                if (!down.moved) {
                    if (dyDown < 18) return;
                    down.moved = true;
                    clearAnimTimer();
                    setCurtainAnimating(false);
                    setCurtainDragging(true);
                    setShowPull(false);
                    document.body.style.userSelect = "none";
                    try {
                        pullRef.current?.setPointerCapture(down.pid);
                    } catch {
                        /* ignore */
                    }
                }
                const height = stageRef.current?.clientHeight || 1;
                setCurtainProgress(1 - dyDown / height);
                down.lastY = e.clientY;
                down.lastT = performance.now();
            }
        };

        const onUp = (e: globalThis.PointerEvent) => {
            const up = upDragRef.current;
            if (up) {
                upDragRef.current = null;
                document.body.style.userSelect = "";
                if (!up.moved) {
                    if (up.fromLift) {
                        finishToggle(true, "trail", true);
                        suppressNextClick();
                    }
                    return;
                }
                setCurtainDragging(false);
                const height = stageRef.current?.clientHeight || 1;
                const totalUp = up.startY - e.clientY;
                const dt = Math.max(1, performance.now() - up.lastT);
                const velocity = (e.clientY - up.lastY) / dt;
                if (totalUp < 24) {
                    settleCurtain(0, true);
                    suppressNextClick();
                    return;
                }
                const progress = clamp01(totalUp / height);
                const shouldOpen = progress > 0.28 || velocity < -0.3;
                finishToggle(shouldOpen, shouldOpen ? "trail" : "lift", shouldOpen);
                suppressNextClick();
                return;
            }

            const down = downDragRef.current;
            if (down) {
                downDragRef.current = null;
                document.body.style.userSelect = "";
                if (!down.moved) {
                    finishToggle(false, "lift", true);
                    suppressNextClick();
                    return;
                }
                setCurtainDragging(false);
                const height = stageRef.current?.clientHeight || 1;
                const totalDown = e.clientY - down.startY;
                const dt = Math.max(1, performance.now() - down.lastT);
                const velocity = (e.clientY - down.lastY) / dt;
                if (totalDown < 18) {
                    finishToggle(false, "lift", true);
                    suppressNextClick();
                    return;
                }
                const progress = clamp01(1 - totalDown / height);
                const shouldClose = progress < 0.72 || velocity > 0.3;
                finishToggle(!shouldClose, shouldClose ? "lift" : "trail", shouldClose);
                suppressNextClick();
                return;
            }
        };

        const onCancel = () => {
            const hadDrag = upDragRef.current !== null || downDragRef.current !== null;
            upDragRef.current = null;
            downDragRef.current = null;
            document.body.style.userSelect = "";
            if (!hadDrag) return;
            setCurtainDragging(false);
            settleCurtain(isOpen ? 1 : 0, true);
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        return () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onCancel);
            upDragRef.current = null;
            downDragRef.current = null;
            document.body.style.userSelect = "";
        };
    }, [
        initialLoaded,
        isOpen,
        recordsExist,
        curtainAnimating,
        settleCurtain,
        setCurtainProgress,
        clearAnimTimer,
        clearRowTips,
        suppressNextClick,
    ]);

    useEffect(() => {
        if (!initialLoaded) return;
        const prevOpen = prevOpenRef.current;
        prevOpenRef.current = isOpen;
        const target = pendingFocusRef.current;
        pendingFocusRef.current = null;
        let resolved: "trail" | "lift" | "core" | null = target;
        const active = document.activeElement as HTMLElement | null;
        if (!resolved && prevOpen === true && !isOpen) {
            if (
                !active ||
                active === document.body ||
                trailRef.current?.contains(active)
            ) {
                resolved = liftRef.current ? "lift" : "core";
            }
        }
        if (!resolved && prevOpen === false && isOpen) {
            if (active && curtainRef.current?.contains(active)) {
                resolved = "trail";
            }
        }
        if (!resolved) return;
        const id = window.setTimeout(() => {
            if (resolved === "trail") {
                trailRef.current?.focus({ preventScroll: true });
            } else if (resolved === "lift") {
                (liftRef.current ?? dialCoreRef.current)?.focus({
                    preventScroll: true,
                });
            } else {
                dialCoreRef.current?.focus({ preventScroll: true });
            }
        }, 0);
        return () => window.clearTimeout(id);
    }, [initialLoaded, isOpen, recordsExist]);

    const refreshConfig = useCallback(async () => {
        try {
            const cfg = await invoke<SyncConfigFlags>("get_config");
            lastConfigErrorRef.current = null;
            const bangumiReady =
                Boolean(cfg.bangumi_enabled) && Boolean(cfg.bangumi_access_token?.trim());
            const traktReady =
                Boolean(cfg.trakt_enabled) &&
                Boolean(cfg.trakt_token_present) &&
                Boolean(cfg.trakt_enable_host?.trim());
            const next = bangumiReady || traktReady;
            setSyncConfigured((prev) => (prev === next ? prev : next));
        } catch (e) {
            const msg = String(e);
            if (lastConfigErrorRef.current !== msg) {
                lastConfigErrorRef.current = msg;
                addToast(msg, true);
            }
        }
    }, [addToast]);

    const refreshSyncs = useCallback(async () => {
        const epoch = syncsEpochRef.current;
        try {
            const page = await invoke<RecentSyncsPage>("get_recent_syncs_page", {
                offset: 0,
                limit: visibleCountRef.current,
            });
            if (epoch !== syncsEpochRef.current) return;
            const sig = `${page.total}|${syncsSignature(page.records)}`;
            if (sig === syncsSigRef.current) return;
            syncsSigRef.current = sig;
            clearRowTips();
            setRecentSyncs(page.records);
            setTotalSyncs(page.total);
        } catch {
            /* ignore */
        }
    }, [clearRowTips]);

    useEffect(() => {
        if (!documentVisible) return;
        const init = setTimeout(() => {
            void Promise.all([refreshConfig(), refreshSyncs()]).finally(() =>
                setInitialLoaded(true),
            );
        }, 0);
        const iv = setInterval(() => void refreshSyncs(), 5000);
        return () => {
            clearTimeout(init);
            clearInterval(iv);
        };
    }, [documentVisible, refreshConfig, refreshSyncs]);

    // Onboarding saves player/sync config directly via IPC and bumps
    // `configRev`; refresh the local sync readiness so the empty state and CTA
    // reflect the new config without waiting for a remount.
    useEffect(() => {
        if (!documentVisible) return;
        const id = setTimeout(() => void refreshConfig(), 0);
        return () => clearTimeout(id);
    }, [configRev, documentVisible, refreshConfig]);

    const handleClearSyncs = useCallback(async () => {
        syncsEpochRef.current += 1;
        try {
            await invoke("clear_recent_syncs");
            syncsEpochRef.current += 1;
            syncsSigRef.current = "";
            visibleCountRef.current = PAGE_STEP;
            clearRowTips();
            setRecentSyncs([]);
            setTotalSyncs(0);
        } catch (e) {
            addToast(`${t("ov_recent_sync_clear_failed")}: ${String(e)}`, true);
        }
    }, [addToast, t, clearRowTips]);

    const handleLoadMore = useCallback(async () => {
        const nextLimit = visibleCountRef.current + PAGE_STEP;
        syncsEpochRef.current += 1;
        const epoch = syncsEpochRef.current;
        try {
            const page = await invoke<RecentSyncsPage>("get_recent_syncs_page", {
                offset: 0,
                limit: nextLimit,
            });
            if (epoch !== syncsEpochRef.current) return;
            syncsEpochRef.current += 1;
            visibleCountRef.current = nextLimit;
            syncsSigRef.current = `${page.total}|${syncsSignature(page.records)}`;
            clearRowTips();
            setRecentSyncs(page.records);
            setTotalSyncs(page.total);
        } catch {
            /* ignore */
        }
    }, [clearRowTips]);

    const handleOpenUrl = useCallback(
        async (url: string) => {
            try {
                await openUrl(url);
            } catch (e) {
                addToast(`${t("toast_open_failed")}: ${String(e)}`, true);
            }
        },
        [addToast, t],
    );

    const handleCopyDiagnostic = useCallback(
        async (recordId: number) => {
            if (copyingId !== null) return;
            setCopyingId(recordId);
            try {
                const md = await invoke<string>("build_sync_diagnostic_markdown", {
                    recordId,
                });
                await navigator.clipboard.writeText(md);
                addToast(t("ov_diag_copied"));
            } catch {
                addToast(t("ov_diag_copy_failed"), true);
            } finally {
                setCopyingId(null);
            }
        },
        [addToast, copyingId, t],
    );

    const dayGroups = useMemo(() => {
        const today = new Date();
        const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
        const groups: { key: string; label: string; records: SyncRecord[] }[] = [];
        for (const rec of recentSyncs) {
            const key = dayKey(rec.timestamp_ms);
            const when = new Date(rec.timestamp_ms);
            let last = groups[groups.length - 1];
            if (!last || last.key !== key) {
                const label = isSameDay(when, today)
                    ? t("ov_day_today")
                    : isSameDay(when, yesterday)
                      ? t("ov_day_yesterday")
                      : `${when.getFullYear()}-${pad2(when.getMonth() + 1)}-${pad2(when.getDate())}`;
                last = { key, label, records: [] };
                groups.push(last);
            }
            last.records.push(rec);
        }
        return groups;
    }, [recentSyncs, t]);

    const hasMore = totalSyncs > recentSyncs.length;

    if (!initialLoaded) {
        return <div className="ov-stage" aria-hidden="true" />;
    }

    // ── Home curtain facade (D1 precision dial) ───────────────────────────────
    const title = !status.running
        ? t("ov_empty_stopped_title")
        : recordsExist
          ? t("ov_empty_ready_title")
          : syncConfigured
            ? t("ov_empty_waiting_title")
            : t("ov_empty_ready_title");
    const sub = !status.running
        ? t("ov_empty_stopped_sub")
        : recordsExist
          ? t("ov_home_facade_records_sub")
          : syncConfigured
            ? t("ov_empty_waiting_sub")
            : t("ov_empty_ready_sub");
    const dialTip = status.running ? t("ov_dial_stop_tip") : t("ov_dial_start_tip");
    const stageClass = `ov-stage${isOpen ? " is-open" : " is-closed"}${
        curtainDragging ? " is-dragging" : ""
    }${curtainAnimating ? " is-animating" : ""}${showPull ? " show-pull" : ""}`;

    const dialFacade = (
        <div className="empty-state view-enter">
            <div className={`dial-hero${status.running ? "" : " is-stopped"}`}>
                <svg className="dial-ring-svg" viewBox="0 0 248 248" aria-hidden="true">
                    <defs>
                        <linearGradient id="kiseki-dial-grad" x1="0" y1="0" x2="1" y2="1">
                            <stop offset="0%" stopColor="#67BFA4" stopOpacity="0.82" />
                            <stop offset="45%" stopColor="#9880D6" stopOpacity="0.76" />
                            <stop offset="80%" stopColor="#E2B4BC" stopOpacity="0.68" />
                            <stop offset="100%" stopColor="#67BFA4" stopOpacity="0.82" />
                        </linearGradient>
                    </defs>
                    <circle
                        cx="124"
                        cy="124"
                        r="115"
                        fill="none"
                        stroke="var(--dial-wire)"
                        strokeWidth="1"
                        strokeDasharray="1.8 5.2"
                        className="dial-spin-ccw"
                    />
                    <g className="dial-spin-cw">
                        <circle
                            cx="124"
                            cy="124"
                            r="90"
                            fill="none"
                            stroke="url(#kiseki-dial-grad)"
                            strokeWidth="1.35"
                        />
                        <circle cx="124" cy="34" r="5.5" fill="#67BFA4" opacity="0.24" />
                        <circle cx="124" cy="34" r="2.6" fill="#B3F0DD" />
                        <circle
                            cx="201.94"
                            cy="169"
                            r="5.5"
                            fill="#9880D6"
                            opacity="0.24"
                        />
                        <circle cx="201.94" cy="169" r="2.6" fill="#D5C8F7" />
                        <circle
                            cx="46.06"
                            cy="169"
                            r="5.5"
                            fill="#E8B2BC"
                            opacity="0.24"
                        />
                        <circle cx="46.06" cy="169" r="2.6" fill="#FCE7E9" />
                    </g>
                    <circle
                        cx="124"
                        cy="124"
                        r="67"
                        fill="var(--dial-core)"
                        stroke="var(--line)"
                        strokeWidth="1"
                    />
                </svg>
                <button
                    ref={dialCoreRef}
                    type="button"
                    className="dial-core-content"
                    title={dialTip}
                    aria-label={dialTip}
                    disabled={serviceBusy}
                    onClick={() => void onToggleService?.()}
                >
                    <span className="dial-kicker">
                        {status.running ? "LISTEN" : "OFFLINE"}
                    </span>
                    <span className="dial-port-lg">127.0.0.1</span>
                    <span className="dial-prism-line" aria-hidden="true" />
                    <span className="dial-port-sub">:{status.port}</span>
                </button>
            </div>

            <div className="empty-title">{title}</div>
            <div className="empty-sub">{sub}</div>
            <ServiceUptimeStrip
                uptimeSecs={status.running ? status.uptime_secs : null}
                visible={documentVisible && !staticMotion && !isOpen && status.running}
                stopped={!status.running}
            />
            <div className="empty-action-slot">
                {status.running && !recordsExist && !syncConfigured && (
                    <button
                        type="button"
                        className="btn-text empty-cta-btn"
                        onClick={onOpenSync}
                    >
                        {t("ov_empty_ready_cta")}
                    </button>
                )}
            </div>
            {recordsExist && (
                <button
                    ref={liftRef}
                    type="button"
                    className="curtain-lift"
                    onClick={handleLiftClick}
                >
                    <span className="curtain-lift-grip" aria-hidden="true" />
                    <span className="curtain-lift-row">
                        <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
                            <path
                                d="M3 7.5L6 4.5L9 7.5"
                                stroke="currentColor"
                                strokeWidth="1.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                        <span>{t("ov_home_timeline_lift")}</span>
                    </span>
                </button>
            )}
        </div>
    );

    return (
        <div
            ref={stageRef}
            className={stageClass}
            data-records={recordsExist ? "true" : "false"}
            onPointerMove={handleStagePointerMove}
            onPointerLeave={handleStagePointerLeave}
            onClickCapture={handleStageClickCapture}
            onFocusCapture={handleStageFocusCapture}
        >
            <section
                ref={trailRef}
                className="ov-trail"
                tabIndex={-1}
                aria-label="Timeline"
                aria-hidden={!isOpen}
                inert={!isOpen}
            >
                <div className="canvas">
                    <div className="view-enter">
                        {dayGroups.map((group, groupIdx) => (
                            <div className="day-block" key={group.key}>
                                <div className="day-head">
                                    <span className="day-tag">{group.label}</span>
                                    {groupIdx === 0 && (
                                        <button
                                            type="button"
                                            className="btn-text dim"
                                            onClick={() => void handleClearSyncs()}
                                        >
                                            {t("ov_recent_sync_clear")}
                                        </button>
                                    )}
                                </div>

                                {group.records.map((rec) => {
                                    const actionable = rec.results.filter(
                                        (r) => r.outcome.kind !== "no_op",
                                    );
                                    const isLocalOnly =
                                        actionable.length === 0 && rec.playback != null;
                                    if (actionable.length === 0 && !isLocalOnly)
                                        return null;

                                    const hasFail = !isLocalOnly && recordHasFailure(rec);
                                    const allAlready =
                                        !isLocalOnly && recordAllAlreadyWatched(rec);
                                    const nodeClass = isLocalOnly
                                        ? "local"
                                        : hasFail
                                          ? "err"
                                          : allAlready
                                            ? "muted"
                                            : "";
                                    const rowToneClass = isLocalOnly
                                        ? "is-local"
                                        : hasFail
                                          ? "is-err"
                                          : allAlready
                                            ? "is-muted"
                                            : "is-ok";

                                    const baseTitle =
                                        rec.series_title?.trim() || rec.title;
                                    const clock = formatClock(rec.timestamp_ms);
                                    const watchedToken = rec.is_movie
                                        ? t("ov_recent_sync_movie")
                                        : rec.watched_summary?.trim() || "";
                                    const epChip = rec.is_movie
                                        ? watchedToken
                                        : rec.season_label && watchedToken
                                          ? `${rec.season_label} ${watchedToken}`
                                          : rec.season_label || watchedToken;

                                    const webUrl = rec.playback?.web_url?.trim() || null;
                                    const hasLink =
                                        webUrl !== null && /^https?:\/\//i.test(webUrl);
                                    const srvName = rec.playback
                                        ? serverDisplayName(rec.playback.server)
                                        : "";
                                    const tipPrimary = [baseTitle, epChip, clock, srvName]
                                        .filter(Boolean)
                                        .join(" · ");
                                    const jumpAriaLabel = hasLink
                                        ? `${tipPrimary} · ${t("ov_node_open_tip", { server: srvName })}`
                                        : undefined;

                                    // Pick the primary watched Bangumi item for the main row;
                                    // remaining Bangumi items + all backfilled items go to the
                                    // R1 expandable drawer.
                                    const bgmActionable = actionable.filter(
                                        (r) => r.platform === "bangumi",
                                    );
                                    const primaryBgmIdx =
                                        pickPrimaryBangumiIndex(bgmActionable);
                                    const primaryBgm =
                                        bgmActionable[primaryBgmIdx] ?? null;
                                    const extraBgm = bgmActionable.filter(
                                        (_, idx) => idx !== primaryBgmIdx,
                                    );
                                    const inline = actionable.filter(
                                        (r) =>
                                            r.platform !== "bangumi" || r === primaryBgm,
                                    );

                                    // Build R1 drawer entries (every backfilled platform entry +
                                    // every extra Bangumi subject, preserving full error states).
                                    const drawerEntries: DrawerEntry[] = [];
                                    const addResultToDrawer = (
                                        r: SyncPlatformResult,
                                        key: string,
                                        isExtra: boolean,
                                    ) => {
                                        const o = r.outcome;
                                        if (o.kind === "no_op") return;
                                        if (o.kind === "failed") {
                                            if (!isExtra) return;
                                            const loc = localizeSyncReason(
                                                o.reason,
                                                locale,
                                            );
                                            drawerEntries.push({
                                                key,
                                                platform: r.platform,
                                                name: o.target_title || baseTitle,
                                                eps: "",
                                                kind: "failed",
                                                badge: o.open_mapping
                                                    ? t("ov_unmatched_short")
                                                    : shortErrorBadge(loc),
                                                tip: loc,
                                                url: o.url,
                                                openMapping: Boolean(o.open_mapping),
                                                mappingHint: o.mapping_hint ?? null,
                                                searchUrl: o.search_url ?? null,
                                            });
                                            return;
                                        }
                                        if (o.kind === "already_watched") {
                                            if (!isExtra) return;
                                            drawerEntries.push({
                                                key,
                                                platform: r.platform,
                                                name: o.target_title || baseTitle,
                                                eps: rec.is_movie
                                                    ? ""
                                                    : o.episodes_summary ||
                                                      t("ov_recent_sync_already"),
                                                kind: "ok",
                                                url: o.url,
                                            });
                                            return;
                                        }
                                        const hasBf =
                                            o.backfill_count > 0 ||
                                            Boolean(o.backfill_summary?.trim());
                                        if (!isExtra && !hasBf) return;
                                        const rawBf = o.backfill_summary?.trim();
                                        const epsText = rec.is_movie
                                            ? ""
                                            : rawBf
                                              ? t("ov_recent_sync_backfill_eps", {
                                                    range: rawBf,
                                                })
                                              : o.backfill_count > 0
                                                ? t("ov_recent_sync_plus_eps", {
                                                      count: String(o.backfill_count),
                                                  })
                                                : o.episodes_summary || "";
                                        const traktTitle = cleanTraktTitle(
                                            o.target_title?.trim() || baseTitle,
                                            rec.season_label,
                                        );
                                        const name =
                                            r.platform === "bangumi"
                                                ? o.target_title || baseTitle
                                                : rec.season_label
                                                  ? `${traktTitle} · ${rec.season_label}`
                                                  : traktTitle;
                                        const locReason =
                                            o.kind === "partial"
                                                ? localizeSyncReason(o.reason, locale)
                                                : undefined;
                                        drawerEntries.push({
                                            key,
                                            platform: r.platform,
                                            name,
                                            eps: epsText,
                                            kind: o.kind === "partial" ? "partial" : "ok",
                                            badge:
                                                o.kind === "partial"
                                                    ? t("ov_recent_sync_partial")
                                                    : undefined,
                                            tip: locReason,
                                            url: o.url,
                                        });
                                    };

                                    if (primaryBgm) {
                                        addResultToDrawer(
                                            primaryBgm,
                                            `${rec.id}-bf-bgm-main`,
                                            false,
                                        );
                                    }
                                    extraBgm.forEach((r, idx) =>
                                        addResultToDrawer(
                                            r,
                                            `${rec.id}-bf-bgm-${idx}`,
                                            true,
                                        ),
                                    );
                                    actionable
                                        .filter((r) => r.platform === "trakt")
                                        .forEach((r, idx) =>
                                            addResultToDrawer(
                                                r,
                                                `${rec.id}-bf-trakt-${idx}`,
                                                false,
                                            ),
                                        );

                                    const showBackfillPill =
                                        !isLocalOnly &&
                                        (rec.backfill_count > 0 || extraBgm.length > 0);
                                    const drawerHasIssue = drawerEntries.some(
                                        (e) =>
                                            e.kind === "partial" || e.kind === "failed",
                                    );
                                    const backfillLabel =
                                        rec.backfill_count > 0
                                            ? t("ov_recent_sync_plus_eps", {
                                                  count: String(rec.backfill_count),
                                              })
                                            : t("ov_target_backfill_items", {
                                                  count: String(extraBgm.length),
                                              });
                                    const backfillHoverTip = drawerEntries
                                        .slice(0, 6)
                                        .map((e) =>
                                            e.eps
                                                ? `${platformLabel(e.platform)}: ${e.name} ${e.eps}`
                                                : `${platformLabel(e.platform)}: ${e.name} (${e.badge ?? ""})`,
                                        )
                                        .join("\n");

                                    const diagEligible =
                                        !isLocalOnly && rec.bangumi_diagnostic != null;
                                    const expandedNow = expanded[rec.id] === true;

                                    return (
                                        <div
                                            className={`tl-row hover-host ${rowToneClass}${
                                                hasLink ? " has-link" : ""
                                            }${isLocalOnly ? " is-local-only" : ""}`}
                                            key={rec.id}
                                            tabIndex={hasLink ? undefined : 0}
                                            onFocus={
                                                hasLink
                                                    ? undefined
                                                    : (e) => {
                                                          if (
                                                              !e.currentTarget.matches(
                                                                  ":focus-visible",
                                                              )
                                                          ) {
                                                              return;
                                                          }
                                                          showFocusTip(
                                                              e.currentTarget,
                                                              tipPrimary,
                                                          );
                                                      }
                                            }
                                            onBlur={
                                                hasLink
                                                    ? undefined
                                                    : (e) => {
                                                          const row = e.currentTarget;
                                                          const next =
                                                              e.relatedTarget as Node | null;
                                                          if (
                                                              !next ||
                                                              !row.contains(next)
                                                          ) {
                                                              hideFocusTip(row);
                                                          }
                                                      }
                                            }
                                        >
                                            <div className="tl-time">{clock}</div>
                                            <div className="tl-axis">
                                                {hasLink ? (
                                                    <button
                                                        type="button"
                                                        className="tl-node-btn"
                                                        aria-label={jumpAriaLabel}
                                                        onMouseEnter={(e) => {
                                                            const row =
                                                                e.currentTarget.closest<HTMLDivElement>(
                                                                    ".tl-row",
                                                                );
                                                            if (row) {
                                                                showHoverTip(
                                                                    row,
                                                                    tipPrimary,
                                                                );
                                                            }
                                                        }}
                                                        onMouseLeave={(e) => {
                                                            const row =
                                                                e.currentTarget.closest<HTMLDivElement>(
                                                                    ".tl-row",
                                                                );
                                                            if (row) hideHoverTip(row);
                                                        }}
                                                        onFocus={(e) => {
                                                            if (
                                                                !e.currentTarget.matches(
                                                                    ":focus-visible",
                                                                )
                                                            ) {
                                                                return;
                                                            }
                                                            const row =
                                                                e.currentTarget.closest<HTMLDivElement>(
                                                                    ".tl-row",
                                                                );
                                                            if (row) {
                                                                showFocusTip(
                                                                    row,
                                                                    tipPrimary,
                                                                );
                                                            }
                                                        }}
                                                        onBlur={(e) => {
                                                            const row =
                                                                e.currentTarget.closest<HTMLDivElement>(
                                                                    ".tl-row",
                                                                );
                                                            if (row) hideFocusTip(row);
                                                        }}
                                                        onClick={() =>
                                                            void handleOpenUrl(webUrl)
                                                        }
                                                    >
                                                        <span
                                                            className={`t-node ${nodeClass}`}
                                                        />
                                                    </button>
                                                ) : (
                                                    <span className="tl-node-wrap">
                                                        <span
                                                            className={`t-node ${nodeClass}`}
                                                        />
                                                    </span>
                                                )}
                                            </div>
                                            <div className="tl-main">
                                                <div className="tl-top">
                                                    <div className="tl-title-wrap">
                                                        <span className="tl-title">
                                                            {baseTitle}
                                                        </span>
                                                        {epChip && showBackfillPill ? (
                                                            <span className="ep-compound">
                                                                <span className="ep-c-left">
                                                                    {epChip}
                                                                </span>
                                                                <button
                                                                    type="button"
                                                                    className={`ep-c-right${expandedNow ? " open" : ""}`}
                                                                    title={
                                                                        backfillHoverTip ||
                                                                        backfillLabel
                                                                    }
                                                                    aria-expanded={
                                                                        expandedNow
                                                                    }
                                                                    onClick={() =>
                                                                        setExpanded(
                                                                            (prev) => ({
                                                                                ...prev,
                                                                                [rec.id]:
                                                                                    !prev[
                                                                                        rec
                                                                                            .id
                                                                                    ],
                                                                            }),
                                                                        )
                                                                    }
                                                                >
                                                                    {drawerHasIssue && (
                                                                        <span
                                                                            className="bf-err-dot"
                                                                            aria-hidden="true"
                                                                        />
                                                                    )}
                                                                    <span>
                                                                        {backfillLabel}
                                                                    </span>
                                                                    {drawerEntries.length >
                                                                        0 && (
                                                                        <ChevronGlyph />
                                                                    )}
                                                                </button>
                                                            </span>
                                                        ) : (
                                                            <>
                                                                {epChip && (
                                                                    <span className="ep-chip">
                                                                        {epChip}
                                                                    </span>
                                                                )}
                                                                {showBackfillPill && (
                                                                    <button
                                                                        type="button"
                                                                        className={`bf-standalone-btn${expandedNow ? " open" : ""}`}
                                                                        title={
                                                                            backfillHoverTip ||
                                                                            backfillLabel
                                                                        }
                                                                        aria-expanded={
                                                                            expandedNow
                                                                        }
                                                                        onClick={() =>
                                                                            setExpanded(
                                                                                (
                                                                                    prev,
                                                                                ) => ({
                                                                                    ...prev,
                                                                                    [rec.id]:
                                                                                        !prev[
                                                                                            rec
                                                                                                .id
                                                                                        ],
                                                                                }),
                                                                            )
                                                                        }
                                                                    >
                                                                        {drawerHasIssue && (
                                                                            <span
                                                                                className="bf-err-dot"
                                                                                aria-hidden="true"
                                                                            />
                                                                        )}
                                                                        <span>
                                                                            {
                                                                                backfillLabel
                                                                            }
                                                                        </span>
                                                                        {drawerEntries.length >
                                                                            0 && (
                                                                            <ChevronGlyph />
                                                                        )}
                                                                    </button>
                                                                )}
                                                            </>
                                                        )}
                                                    </div>
                                                    {diagEligible && (
                                                        <button
                                                            type="button"
                                                            className="btn-text hover-diag"
                                                            title={t("ov_diag_copy_tip")}
                                                            onClick={() =>
                                                                void handleCopyDiagnostic(
                                                                    rec.id,
                                                                )
                                                            }
                                                        >
                                                            <CopyGlyph />
                                                            {t("ov_diag_copy")}
                                                        </button>
                                                    )}
                                                </div>

                                                {!isLocalOnly && (
                                                    <div className="tl-targets">
                                                        {inline.map((r, idx) => {
                                                            const pLabel = platformLabel(
                                                                r.platform,
                                                            );
                                                            const pIcon =
                                                                r.platform ===
                                                                "bangumi" ? (
                                                                    <BangumiIcon
                                                                        size={14}
                                                                        className="plat-icon"
                                                                    />
                                                                ) : (
                                                                    <TraktIcon
                                                                        size={14}
                                                                        className="plat-icon"
                                                                    />
                                                                );
                                                            const key = `${rec.id}-t-${r.platform}-${idx}`;
                                                            const o = r.outcome;
                                                            if (o.kind === "no_op")
                                                                return null;

                                                            // Failed outcome: unmatched integrates search into
                                                            // Bangumi pill and mapping jump into `未匹配` tag.
                                                            if (o.kind === "failed") {
                                                                const localizedReason =
                                                                    localizeSyncReason(
                                                                        o.reason,
                                                                        locale,
                                                                    );
                                                                if (o.open_mapping) {
                                                                    const searchTip =
                                                                        o.search_url
                                                                            ? `${t("ov_search_in_bgm", { title: baseTitle })}\n${decodeSearchUrl(o.search_url)}`
                                                                            : undefined;
                                                                    return (
                                                                        <span
                                                                            key={key}
                                                                            className="unmatched-group"
                                                                        >
                                                                            {o.search_url ? (
                                                                                <button
                                                                                    type="button"
                                                                                    className="cap-search-btn"
                                                                                    title={
                                                                                        searchTip
                                                                                    }
                                                                                    onClick={() =>
                                                                                        void handleOpenUrl(
                                                                                            o.search_url as string,
                                                                                        )
                                                                                    }
                                                                                >
                                                                                    {
                                                                                        pIcon
                                                                                    }
                                                                                    <span>
                                                                                        {
                                                                                            pLabel
                                                                                        }
                                                                                    </span>
                                                                                    <SearchGlyph />
                                                                                </button>
                                                                            ) : o.url ? (
                                                                                <button
                                                                                    type="button"
                                                                                    className="cap-search-btn"
                                                                                    title={
                                                                                        o.url
                                                                                    }
                                                                                    onClick={() =>
                                                                                        void handleOpenUrl(
                                                                                            o.url as string,
                                                                                        )
                                                                                    }
                                                                                >
                                                                                    {
                                                                                        pIcon
                                                                                    }
                                                                                    <span>
                                                                                        {
                                                                                            pLabel
                                                                                        }
                                                                                    </span>
                                                                                </button>
                                                                            ) : (
                                                                                <span className="mini-cap">
                                                                                    {
                                                                                        pIcon
                                                                                    }
                                                                                    <span>
                                                                                        {
                                                                                            pLabel
                                                                                        }
                                                                                    </span>
                                                                                </span>
                                                                            )}
                                                                            <button
                                                                                type="button"
                                                                                className="warn-btn"
                                                                                title={t(
                                                                                    "ov_recent_sync_open_mapping_tip",
                                                                                )}
                                                                                onClick={() =>
                                                                                    onOpenBangumiMapping(
                                                                                        o.mapping_hint ??
                                                                                            undefined,
                                                                                    )
                                                                                }
                                                                            >
                                                                                {t(
                                                                                    "ov_unmatched_short",
                                                                                )}
                                                                            </button>
                                                                        </span>
                                                                    );
                                                                }
                                                                const linkTarget =
                                                                    o.url || o.search_url;
                                                                return (
                                                                    <span
                                                                        key={key}
                                                                        className="unmatched-group"
                                                                    >
                                                                        {linkTarget ? (
                                                                            <button
                                                                                type="button"
                                                                                className="cap-search-btn"
                                                                                title={decodeSearchUrl(
                                                                                    linkTarget,
                                                                                )}
                                                                                onClick={() =>
                                                                                    void handleOpenUrl(
                                                                                        linkTarget,
                                                                                    )
                                                                                }
                                                                            >
                                                                                {pIcon}
                                                                                <span>
                                                                                    {
                                                                                        pLabel
                                                                                    }
                                                                                </span>
                                                                            </button>
                                                                        ) : (
                                                                            <span className="mini-cap">
                                                                                {pIcon}
                                                                                <span>
                                                                                    {
                                                                                        pLabel
                                                                                    }
                                                                                </span>
                                                                            </span>
                                                                        )}
                                                                        <span
                                                                            className="bf-badge-err"
                                                                            title={
                                                                                localizedReason
                                                                            }
                                                                        >
                                                                            {shortErrorBadge(
                                                                                localizedReason,
                                                                            )}
                                                                        </span>
                                                                    </span>
                                                                );
                                                            }

                                                            const targetName =
                                                                r.platform === "bangumi"
                                                                    ? o.target_title ||
                                                                      baseTitle
                                                                    : cleanTraktTitle(
                                                                          o.target_title?.trim() ||
                                                                              baseTitle,
                                                                          rec.season_label,
                                                                      );
                                                            const epToken = rec.is_movie
                                                                ? ""
                                                                : r.platform === "bangumi"
                                                                  ? o.current_summary?.trim() ||
                                                                    ""
                                                                  : formatTraktEpisode(
                                                                        rec,
                                                                        o.current_summary ||
                                                                            "",
                                                                    );
                                                            const alreadyNote =
                                                                o.kind ===
                                                                "already_watched"
                                                                    ? t(
                                                                          "ov_recent_sync_already",
                                                                      )
                                                                    : "";
                                                            const partialReason =
                                                                o.kind === "partial"
                                                                    ? localizeSyncReason(
                                                                          o.reason,
                                                                          locale,
                                                                      )
                                                                    : "";

                                                            const inner = (
                                                                <>
                                                                    <span className="mini-cap">
                                                                        {pIcon}
                                                                        <span>
                                                                            {pLabel}
                                                                        </span>
                                                                    </span>
                                                                    <span className="t2-text">
                                                                        {targetName}
                                                                        {epToken && (
                                                                            <>
                                                                                <span className="t2-sep">
                                                                                    ·
                                                                                </span>
                                                                                <span className="t2-ep">
                                                                                    {
                                                                                        epToken
                                                                                    }
                                                                                </span>
                                                                            </>
                                                                        )}
                                                                        {alreadyNote && (
                                                                            <>
                                                                                <span className="t2-sep">
                                                                                    ·
                                                                                </span>
                                                                                <span className="t2-muted-note">
                                                                                    {
                                                                                        alreadyNote
                                                                                    }
                                                                                </span>
                                                                            </>
                                                                        )}
                                                                    </span>
                                                                </>
                                                            );

                                                            const mainEl = o.url ? (
                                                                <button
                                                                    type="button"
                                                                    className={`t2-link${
                                                                        o.kind ===
                                                                        "already_watched"
                                                                            ? " muted"
                                                                            : ""
                                                                    }`}
                                                                    title={
                                                                        r.platform ===
                                                                            "bangumi" &&
                                                                        o.url.startsWith(
                                                                            BGM_SEARCH_PREFIX,
                                                                        )
                                                                            ? decodeSearchUrl(
                                                                                  o.url,
                                                                              )
                                                                            : o.url
                                                                    }
                                                                    onClick={() =>
                                                                        void handleOpenUrl(
                                                                            o.url as string,
                                                                        )
                                                                    }
                                                                >
                                                                    {inner}
                                                                </button>
                                                            ) : (
                                                                <span
                                                                    className={`t2-link is-static${
                                                                        o.kind ===
                                                                        "already_watched"
                                                                            ? " muted"
                                                                            : ""
                                                                    }`}
                                                                >
                                                                    {inner}
                                                                </span>
                                                            );

                                                            if (o.kind === "partial") {
                                                                return (
                                                                    <span
                                                                        key={key}
                                                                        className="unmatched-group"
                                                                    >
                                                                        {mainEl}
                                                                        <span
                                                                            className="bf-badge-warn"
                                                                            title={
                                                                                partialReason
                                                                            }
                                                                        >
                                                                            {t(
                                                                                "ov_recent_sync_partial",
                                                                            )}
                                                                        </span>
                                                                    </span>
                                                                );
                                                            }
                                                            return (
                                                                <span
                                                                    key={key}
                                                                    style={{
                                                                        display:
                                                                            "contents",
                                                                    }}
                                                                >
                                                                    {mainEl}
                                                                </span>
                                                            );
                                                        })}
                                                    </div>
                                                )}

                                                {!isLocalOnly &&
                                                    drawerEntries.length > 0 && (
                                                        <div
                                                            className={`bf-collapse${
                                                                expandedNow ? " open" : ""
                                                            }`}
                                                        >
                                                            <div className="bf-collapse-inner">
                                                                <div className="bf-drawer">
                                                                    {drawerEntries.map(
                                                                        (entry) => {
                                                                            const smIcon =
                                                                                entry.platform ===
                                                                                "bangumi" ? (
                                                                                    <BangumiIcon
                                                                                        size={
                                                                                            13
                                                                                        }
                                                                                        className="plat-icon-sm"
                                                                                    />
                                                                                ) : (
                                                                                    <TraktIcon
                                                                                        size={
                                                                                            13
                                                                                        }
                                                                                        className="plat-icon-sm"
                                                                                    />
                                                                                );
                                                                            const hasSearch =
                                                                                Boolean(
                                                                                    entry.searchUrl,
                                                                                );
                                                                            const hasMapping =
                                                                                Boolean(
                                                                                    entry.openMapping,
                                                                                );
                                                                            const mainAction =
                                                                                entry.url
                                                                                    ? {
                                                                                          label: entry.name,
                                                                                          onClick:
                                                                                              () =>
                                                                                                  void handleOpenUrl(
                                                                                                      entry.url as string,
                                                                                                  ),
                                                                                      }
                                                                                    : hasSearch
                                                                                      ? {
                                                                                            label: entry.name,
                                                                                            onClick:
                                                                                                () =>
                                                                                                    void handleOpenUrl(
                                                                                                        entry.searchUrl as string,
                                                                                                    ),
                                                                                        }
                                                                                      : null;
                                                                            const mappingAction =
                                                                                hasMapping
                                                                                    ? {
                                                                                          label: t(
                                                                                              "ov_unmatched_short",
                                                                                          ),
                                                                                          onClick:
                                                                                              () =>
                                                                                                  onOpenBangumiMapping(
                                                                                                      entry.mappingHint ??
                                                                                                          undefined,
                                                                                                  ),
                                                                                      }
                                                                                    : null;
                                                                            const rowLabel =
                                                                                [
                                                                                    platformLabel(
                                                                                        entry.platform,
                                                                                    ),
                                                                                    entry.name,
                                                                                    entry.badge,
                                                                                    entry.eps,
                                                                                ]
                                                                                    .filter(
                                                                                        Boolean,
                                                                                    )
                                                                                    .join(
                                                                                        " ",
                                                                                    );
                                                                            const rowBody =
                                                                                (
                                                                                    <>
                                                                                        <span className="bf-subrow-left">
                                                                                            {
                                                                                                smIcon
                                                                                            }
                                                                                            <span className="sr-only">
                                                                                                {platformLabel(
                                                                                                    entry.platform,
                                                                                                )}
                                                                                            </span>
                                                                                            <span className="bf-subrow-name">
                                                                                                {
                                                                                                    entry.name
                                                                                                }
                                                                                            </span>
                                                                                        </span>
                                                                                        <span className="bf-subrow-right">
                                                                                            {entry.badge &&
                                                                                                !(
                                                                                                    mainAction &&
                                                                                                    mappingAction
                                                                                                ) && (
                                                                                                    <span
                                                                                                        className={
                                                                                                            entry.kind ===
                                                                                                            "failed"
                                                                                                                ? "bf-badge-err"
                                                                                                                : "bf-badge-warn"
                                                                                                        }
                                                                                                        title={
                                                                                                            entry.tip
                                                                                                        }
                                                                                                    >
                                                                                                        {
                                                                                                            entry.badge
                                                                                                        }
                                                                                                    </span>
                                                                                                )}
                                                                                            {entry.eps && (
                                                                                                <span className="bf-subrow-eps">
                                                                                                    {
                                                                                                        entry.eps
                                                                                                    }
                                                                                                </span>
                                                                                            )}
                                                                                        </span>
                                                                                    </>
                                                                                );
                                                                            if (
                                                                                !mainAction &&
                                                                                !mappingAction
                                                                            ) {
                                                                                return (
                                                                                    <span
                                                                                        key={
                                                                                            entry.key
                                                                                        }
                                                                                        className="bf-subrow is-static"
                                                                                        title={
                                                                                            entry.tip
                                                                                        }
                                                                                    >
                                                                                        {
                                                                                            rowBody
                                                                                        }
                                                                                    </span>
                                                                                );
                                                                            }
                                                                            if (
                                                                                mainAction &&
                                                                                mappingAction
                                                                            ) {
                                                                                return (
                                                                                    <span
                                                                                        key={
                                                                                            entry.key
                                                                                        }
                                                                                        className="bf-subrow bf-subrow-dual"
                                                                                        title={
                                                                                            entry.tip ||
                                                                                            (entry.searchUrl
                                                                                                ? decodeSearchUrl(
                                                                                                      entry.searchUrl,
                                                                                                  )
                                                                                                : undefined)
                                                                                        }
                                                                                    >
                                                                                        <button
                                                                                            type="button"
                                                                                            className="bf-subrow-action"
                                                                                            aria-label={
                                                                                                rowLabel
                                                                                            }
                                                                                            onClick={
                                                                                                mainAction.onClick
                                                                                            }
                                                                                        >
                                                                                            {
                                                                                                rowBody
                                                                                            }
                                                                                        </button>
                                                                                        <button
                                                                                            type="button"
                                                                                            className="bf-badge-err bf-subrow-map"
                                                                                            aria-label={`${platformLabel(
                                                                                                entry.platform,
                                                                                            )} ${t(
                                                                                                "ov_recent_sync_open_mapping_tip",
                                                                                            )}`}
                                                                                            onClick={
                                                                                                mappingAction.onClick
                                                                                            }
                                                                                        >
                                                                                            {
                                                                                                mappingAction.label
                                                                                            }
                                                                                        </button>
                                                                                    </span>
                                                                                );
                                                                            }
                                                                            const action =
                                                                                mainAction ??
                                                                                mappingAction;
                                                                            if (!action) {
                                                                                return null;
                                                                            }
                                                                            return (
                                                                                <button
                                                                                    key={
                                                                                        entry.key
                                                                                    }
                                                                                    type="button"
                                                                                    className="bf-subrow"
                                                                                    title={
                                                                                        entry.tip ||
                                                                                        entry.url ||
                                                                                        (entry.searchUrl
                                                                                            ? decodeSearchUrl(
                                                                                                  entry.searchUrl,
                                                                                              )
                                                                                            : undefined)
                                                                                    }
                                                                                    aria-label={
                                                                                        rowLabel
                                                                                    }
                                                                                    onClick={
                                                                                        action.onClick
                                                                                    }
                                                                                >
                                                                                    {
                                                                                        rowBody
                                                                                    }
                                                                                </button>
                                                                            );
                                                                        },
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </div>
                                                    )}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        ))}

                        {hasMore && (
                            <div className="tl-more">
                                <button
                                    type="button"
                                    className="btn-text dim"
                                    onClick={() => void handleLoadMore()}
                                >
                                    {`${t("ov_load_more")} (${totalSyncs - recentSyncs.length})`}
                                </button>
                            </div>
                        )}
                        {activeTip && (
                            <TimelineTooltip
                                anchor={activeTip.row}
                                primary={activeTip.primary}
                            />
                        )}
                    </div>
                </div>
            </section>

            <button
                ref={pullRef}
                type="button"
                className="curtain-pull"
                aria-label={t("ov_home_curtain_pull")}
                title={t("ov_home_curtain_pull")}
                aria-hidden={!isOpen || !recordsExist}
                disabled={!isOpen || !recordsExist}
                tabIndex={isOpen && recordsExist ? undefined : -1}
                onPointerDown={handlePullPointerDown}
                onClick={handlePullClick}
            >
                <svg
                    width="24"
                    height="16"
                    viewBox="0 0 24 16"
                    fill="none"
                    aria-hidden="true"
                >
                    <path
                        d="M4 0v7.2c0 2.5 2 4.5 4.5 4.5h7c2.5 0 4.5-2 4.5-4.5V0"
                        stroke="currentColor"
                        strokeWidth="1.1"
                        strokeLinecap="round"
                    />
                </svg>
            </button>

            <section
                ref={curtainRef}
                className="ov-curtain"
                aria-hidden={isOpen}
                inert={isOpen}
                onPointerDown={handleCurtainPointerDown}
            >
                <div className="mist-top" aria-hidden="true" />
                {dialFacade}
            </section>
        </div>
    );
}
